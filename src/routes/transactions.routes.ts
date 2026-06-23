import { Router } from 'express';
import prisma from '../utils/db';
import { authenticateToken, authorize } from '../middleware/auth.middleware';

const router = Router();

router.use(authenticateToken);

// ─── Helper: read the latest dual balances for a client user ────────────────
async function getLatestBalances(tx: any, clientUserId: string, clientProfileId: string) {
  const lastEntry = await tx.ledgerEntry.findFirst({
    where: { userId: clientUserId },
    orderBy: { createdAt: 'desc' },
  });

  if (lastEntry) {
    return {
      debitCash:  lastEntry.debitCashAfter  ?? 0,
      debitBank:  lastEntry.debitBankAfter  ?? 0,
      creditCash: lastEntry.creditCashAfter ?? 0,
      creditBank: lastEntry.creditBankAfter ?? 0,
    };
  }

  // No entries yet — use opening balances from client profile
  const profile = await tx.clientProfile.findUnique({
    where: { id: clientProfileId },
    select: {
      openingDebitCash:  true,
      openingDebitBank:  true,
      openingCreditCash: true,
      openingCreditBank: true,
    },
  });

  return {
    debitCash:  profile?.openingDebitCash  ?? 0,
    debitBank:  profile?.openingDebitBank  ?? 0,
    creditCash: profile?.openingCreditCash ?? 0,
    creditBank: profile?.openingCreditBank ?? 0,
  };
}

// ─── GET / ───────────────────────────────────────────────────────────────────
router.get('/', async (req, res) => {
  try {
    const { clientId, officeId, status, direction, method, startDate, endDate } = req.query;

    const where: Record<string, any> = {};
    if (clientId) where.clientId = clientId as string;
    if (officeId) where.officeId = officeId as string;
    if (status) where.status = status as string;
    if (direction) where.direction = direction as string;
    if (method) where.method = method as string;

    if (startDate || endDate) {
      const dateFilter: Record<string, Date> = {};
      if (startDate) {
        const start = new Date(startDate as string);
        start.setHours(0, 0, 0, 0);
        dateFilter.gte = start;
      }
      if (endDate) {
        const end = new Date(endDate as string);
        end.setHours(23, 59, 59, 999);
        dateFilter.lte = end;
      }
      where.createdAt = dateFilter;
    }

    const transactions = await prisma.transaction.findMany({
      where,
      include: {
        client: {
          include: { user: { select: { firstName: true, lastName: true } } },
        },
        performedBy: { select: { id: true, firstName: true, lastName: true, role: true } },
        office: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    res.json(transactions);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch transactions' });
  }
});

// ─── POST / — Create Transaction ─────────────────────────────────────────────
router.post('/', authorize(['SUPER_ADMIN', 'OFFICE_STAFF', 'FIELD_WORKER']), async (req, res) => {
  const {
    direction,
    method,
    amount,
    cashAmount,
    bankAmount,
    bankAccountNumber,
    bankName,
    bankReference,
    ifscCode,
    companyBankAccount,
    clientId,
    officeId,
    description,
    agentName,
    agentPhone,
    clientSignature,
    authorizedSignature,
    performedById: overridePerformerId,
    createdAt,
  } = req.body;

  const jwtUserId = req.user!.userId;
  const jwtRole = req.user!.role;

  if (!direction || !method || !amount || !clientId) {
    return res.status(400).json({ error: 'direction, method, amount, and clientId are required' });
  }

  if (!['IN', 'OUT'].includes(direction)) {
    return res.status(400).json({ error: 'direction must be IN or OUT' });
  }

  if (!['CASH', 'BANK', 'CASH_BANK'].includes(method)) {
    return res.status(400).json({ error: 'method must be CASH, BANK, or CASH_BANK' });
  }

  if ((method === 'BANK' || method === 'CASH_BANK') && (!bankAccountNumber || !bankName || !bankReference || !ifscCode || !companyBankAccount)) {
    return res.status(400).json({ error: 'bankAccountNumber, bankName, bankReference, ifscCode, and companyBankAccount are required for BANK/CASH_BANK' });
  }

  if (method === 'CASH_BANK') {
    if (!cashAmount || !bankAmount) {
      return res.status(400).json({ error: 'cashAmount and bankAmount required for CASH_BANK method' });
    }
    if (Math.abs((Number(cashAmount) + Number(bankAmount)) - Number(amount)) > 0.01) {
      return res.status(400).json({ error: 'cashAmount + bankAmount must equal amount' });
    }
  }

  // Resolve cash/bank parts
  const totalAmount = Number(amount);
  let cashPart = 0;
  let bankPart = 0;
  if (method === 'CASH') {
    cashPart = totalAmount;
  } else if (method === 'BANK') {
    bankPart = totalAmount;
  } else {
    cashPart = Number(cashAmount || 0);
    bankPart = Number(bankAmount || 0);
  }

  // Determine the actual performer
  let effectivePerformerId = jwtUserId;
  if (overridePerformerId && (jwtRole === 'SUPER_ADMIN' || jwtRole === 'OFFICE_STAFF')) {
    effectivePerformerId = overridePerformerId;
  }

  let customDate: Date | null = null;
  if (createdAt) {
    const parsedDate = new Date(createdAt);
    if (!isNaN(parsedDate.getTime())) {
      customDate = parsedDate;
      if (typeof createdAt === 'string' && createdAt.length === 10 && /^\d{4}-\d{2}-\d{2}$/.test(createdAt)) {
        const now = new Date();
        customDate.setHours(now.getHours(), now.getMinutes(), now.getSeconds(), now.getMilliseconds());
      }
    }
  }
  const txDate = customDate ? new Date(customDate) : new Date();
  const txDay = new Date(txDate);
  txDay.setHours(0, 0, 0, 0);

  try {
    const [performerUser, clientProfile] = await Promise.all([
      prisma.user.findUnique({ where: { id: effectivePerformerId }, select: { firstName: true, lastName: true, role: true } }),
      prisma.clientProfile.findUnique({ where: { id: clientId }, select: { userId: true } }),
    ]);

    if (!performerUser) return res.status(404).json({ error: 'Performer user not found' });
    if (!clientProfile) return res.status(404).json({ error: 'Client not found' });

    const performedByLabel =
      jwtRole === 'SUPER_ADMIN' && !overridePerformerId
        ? 'Admin'
        : `${performerUser.firstName} ${performerUser.lastName}`.trim();

    const result = await prisma.$transaction(async (tx) => {
      // Read current balances
      const prev = await getLatestBalances(tx, clientProfile.userId, clientId);

      // ── Validate: amount must not exceed the relevant pending balance ────────
      if (direction === 'OUT') {
        // Debit transaction — business pays client
        if (method === 'CASH' && cashPart > prev.debitCash + 0.01) {
          throw new Error(`Cash debit payment ₹${cashPart} exceeds pending debit cash balance ₹${prev.debitCash}`);
        }
        if (method === 'BANK' && bankPart > prev.debitBank + 0.01) {
          throw new Error(`Bank debit payment ₹${bankPart} exceeds pending debit bank balance ₹${prev.debitBank}`);
        }
        if (method === 'CASH_BANK') {
          if (cashPart > prev.debitCash + 0.01) {
            throw new Error(`Cash component ₹${cashPart} exceeds pending debit cash balance ₹${prev.debitCash}`);
          }
          if (bankPart > prev.debitBank + 0.01) {
            throw new Error(`Bank component ₹${bankPart} exceeds pending debit bank balance ₹${prev.debitBank}`);
          }
        }
      } else {
        // Credit transaction — client pays business
        if (method === 'CASH' && cashPart > prev.creditCash + 0.01) {
          throw new Error(`Cash credit payment ₹${cashPart} exceeds pending credit cash balance ₹${prev.creditCash}`);
        }
        if (method === 'BANK' && bankPart > prev.creditBank + 0.01) {
          throw new Error(`Bank credit payment ₹${bankPart} exceeds pending credit bank balance ₹${prev.creditBank}`);
        }
        if (method === 'CASH_BANK') {
          if (cashPart > prev.creditCash + 0.01) {
            throw new Error(`Cash component ₹${cashPart} exceeds pending credit cash balance ₹${prev.creditCash}`);
          }
          if (bankPart > prev.creditBank + 0.01) {
            throw new Error(`Bank component ₹${bankPart} exceeds pending credit bank balance ₹${prev.creditBank}`);
          }
        }
      }

      // ── Compute new balances ─────────────────────────────────────────────────
      let newDebitCash  = prev.debitCash;
      let newDebitBank  = prev.debitBank;
      let newCreditCash = prev.creditCash;
      let newCreditBank = prev.creditBank;

      if (direction === 'OUT') {
        // Debit transaction — reduces debit balances
        newDebitCash = Math.max(0, prev.debitCash - cashPart);
        newDebitBank = Math.max(0, prev.debitBank - bankPart);
      } else {
        // Credit transaction — reduces credit balances
        newCreditCash = Math.max(0, prev.creditCash - cashPart);
        newCreditBank = Math.max(0, prev.creditBank - bankPart);
      }

      const netBalance = (newDebitCash + newDebitBank) - (newCreditCash + newCreditBank);

      // ── Create Transaction record ────────────────────────────────────────────
      const transaction = await tx.transaction.create({
        data: {
          direction,
          method,
          amount: totalAmount,
          cashAmount: cashAmount ? Number(cashAmount) : null,
          bankAmount: bankAmount ? Number(bankAmount) : null,
          bankAccountNumber: bankAccountNumber || null,
          bankName: bankName || null,
          bankReference: bankReference || null,
          ifscCode: ifscCode || null,
          companyBankAccount: companyBankAccount || null,
          clientId,
          officeId: officeId || null,
          performedById: effectivePerformerId,
          performedByLabel,
          description: description || null,
          agentName: agentName || null,
          agentPhone: agentPhone || null,
          clientSignature: clientSignature || null,
          authorizedSignature: authorizedSignature || null,
          status: 'COMPLETED',
          createdAt: customDate || undefined,
        },
        include: {
          client: { include: { user: { select: { firstName: true, lastName: true } } } },
          performedBy: { select: { firstName: true, lastName: true, role: true } },
        },
      });

      // ── Create LedgerEntry ───────────────────────────────────────────────────
      await tx.ledgerEntry.create({
        data: {
          userId: clientProfile.userId,
          transactionId: transaction.id,
          credit: direction === 'IN' ? totalAmount : 0,
          debit:  direction === 'OUT' ? totalAmount : 0,
          debitCashAfter:  newDebitCash,
          debitBankAfter:  newDebitBank,
          creditCashAfter: newCreditCash,
          creditBankAfter: newCreditBank,
          balanceAfter:    netBalance,
          createdAt: customDate || undefined,
        },
      });

      // ── Update DailyCash (today only) ────────────────────────────────────────
      const todayAtMidnight = new Date();
      todayAtMidnight.setHours(0, 0, 0, 0);
      const isTodayTransaction = txDay.getTime() === todayAtMidnight.getTime();

      if (isTodayTransaction) {
        const dailyCashUpdate: Record<string, unknown> = { updatedAt: new Date() };
        if (method === 'CASH' || method === 'CASH_BANK') {
          const cAmt = method === 'CASH' ? totalAmount : Number(cashAmount);
          if (direction === 'IN') dailyCashUpdate.cashIn = { increment: cAmt };
          else dailyCashUpdate.cashOut = { increment: cAmt };
        }
        if (method === 'BANK' || method === 'CASH_BANK') {
          const bAmt = method === 'BANK' ? totalAmount : Number(bankAmount);
          if (direction === 'IN') dailyCashUpdate.bankIn = { increment: bAmt };
          else dailyCashUpdate.bankOut = { increment: bAmt };
        }

        const prevDailyCash = await tx.dailyCash.findFirst({
          where: { date: { lt: txDay } },
          orderBy: { date: 'desc' },
        });
        const openingBalance = prevDailyCash?.closingBalance ?? 0;

        const cashAmountVal = method === 'CASH' ? totalAmount : (method === 'CASH_BANK' ? Number(cashAmount) : 0);
        const netCashChange = direction === 'IN' ? cashAmountVal : -cashAmountVal;

        await tx.dailyCash.upsert({
          where: { date: txDay },
          create: {
            date: txDay,
            openingBalance,
            cashIn:  (method === 'CASH' || method === 'CASH_BANK') && direction === 'IN'  ? (method === 'CASH' ? totalAmount : Number(cashAmount)) : 0,
            cashOut: (method === 'CASH' || method === 'CASH_BANK') && direction === 'OUT' ? (method === 'CASH' ? totalAmount : Number(cashAmount)) : 0,
            bankIn:  (method === 'BANK' || method === 'CASH_BANK') && direction === 'IN'  ? (method === 'BANK' ? totalAmount : Number(bankAmount)) : 0,
            bankOut: (method === 'BANK' || method === 'CASH_BANK') && direction === 'OUT' ? (method === 'BANK' ? totalAmount : Number(bankAmount)) : 0,
            closingBalance: openingBalance + netCashChange,
          },
          update: {
            ...(dailyCashUpdate as object),
            closingBalance: { increment: netCashChange },
          },
        });
      }

      await tx.auditLog.create({
        data: {
          action: 'CREATE',
          entityType: 'TRANSACTION',
          entityId: transaction.id,
          performedBy: jwtUserId,
          details: { direction, method, amount: totalAmount, clientId, performedByLabel },
          createdAt: customDate || undefined,
        },
      });

      return transaction;
    });

    res.status(201).json(result);
  } catch (error: any) {
    console.error(error);
    const isValidationError = error.message && (
      error.message.includes('exceeds pending') ||
      error.message.includes('balance')
    );
    res.status(isValidationError ? 400 : 500).json({ error: error.message || 'Transaction failed' });
  }
});

// ─── POST /bulk-delete ────────────────────────────────────────────────────────
router.post('/bulk-delete', authorize(['SUPER_ADMIN', 'OFFICE_STAFF']), async (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: 'ids array is required' });
  }

  try {
    await prisma.$transaction(async (tx) => {
      const originals = await tx.transaction.findMany({
        where: { id: { in: ids } },
        include: { client: { select: { userId: true } } },
      });

      const todayAtMidnight = new Date();
      todayAtMidnight.setHours(0, 0, 0, 0);

      for (const original of originals) {
        if (original.status === 'COMPLETED') {
          const txDate = new Date(original.createdAt);
          txDate.setHours(0, 0, 0, 0);

          if (txDate.getTime() === todayAtMidnight.getTime()) {
            const dailyCashReversal: Record<string, unknown> = {};
            let cashAmountVal = 0;
            if (original.method === 'CASH' || original.method === 'CASH_BANK') {
              const cAmt = original.method === 'CASH' ? original.amount : (original.cashAmount ?? 0);
              cashAmountVal = cAmt;
              if (original.direction === 'IN') dailyCashReversal.cashIn = { decrement: cAmt };
              else dailyCashReversal.cashOut = { decrement: cAmt };
            }
            if (original.method === 'BANK' || original.method === 'CASH_BANK') {
              const bAmt = original.method === 'BANK' ? original.amount : (original.bankAmount ?? 0);
              if (original.direction === 'IN') dailyCashReversal.bankIn = { decrement: bAmt };
              else dailyCashReversal.bankOut = { decrement: bAmt };
            }

            const netCashChange = original.direction === 'IN' ? -cashAmountVal : cashAmountVal;

            await tx.dailyCash.updateMany({
              where: { date: txDate },
              data: {
                ...(dailyCashReversal as object),
                closingBalance: { increment: netCashChange },
              },
            });
          }
        }
      }

      await tx.ledgerEntry.deleteMany({ where: { transactionId: { in: ids } } });
      await tx.transaction.deleteMany({ where: { id: { in: ids } } });

      // Recalculate remaining ledger entries for affected clients
      const affectedUserIds = [...new Set(originals.map(o => o.client.userId))];
      for (const userId of affectedUserIds) {
        await recalculateLedger(tx, userId);
      }
    });

    res.json({ message: 'Transactions deleted successfully' });
  } catch (error: any) {
    console.error(error);
    res.status(400).json({ error: error.message || 'Failed to delete transactions' });
  }
});

// ─── POST /:id/reverse ────────────────────────────────────────────────────────
router.post('/:id/reverse', authorize(['SUPER_ADMIN']), async (req, res) => {
  const id = req.params.id as string;
  const performedById = req.user!.userId;

  try {
    const original = await prisma.transaction.findUnique({
      where: { id },
      include: { client: { select: { userId: true } } },
    });
    if (!original) return res.status(404).json({ error: 'Transaction not found' });
    if (original.status === 'REVERSED') {
      return res.status(400).json({ error: 'Transaction already reversed' });
    }

    const result = await prisma.$transaction(async (tx) => {
      await tx.transaction.update({ where: { id }, data: { status: 'REVERSED' } });

      // Delete ledger entry for this transaction
      await tx.ledgerEntry.deleteMany({ where: { transactionId: id } });

      // Recalculate all entries for this client
      await recalculateLedger(tx, original.client.userId);

      // Reverse DailyCash (today only)
      const origDate = new Date(original.createdAt);
      origDate.setHours(0, 0, 0, 0);
      const todayAtMidnight = new Date();
      todayAtMidnight.setHours(0, 0, 0, 0);

      if (origDate.getTime() === todayAtMidnight.getTime()) {
        const dailyCashReversal: Record<string, unknown> = {};
        let cashAmountVal = 0;
        if (original.method === 'CASH' || original.method === 'CASH_BANK') {
          const cAmt = original.method === 'CASH' ? original.amount : (original.cashAmount ?? 0);
          cashAmountVal = cAmt;
          if (original.direction === 'IN') dailyCashReversal.cashIn = { decrement: cAmt };
          else dailyCashReversal.cashOut = { decrement: cAmt };
        }
        if (original.method === 'BANK' || original.method === 'CASH_BANK') {
          const bAmt = original.method === 'BANK' ? original.amount : (original.bankAmount ?? 0);
          if (original.direction === 'IN') dailyCashReversal.bankIn = { decrement: bAmt };
          else dailyCashReversal.bankOut = { decrement: bAmt };
        }

        const netCashChange = original.direction === 'IN' ? -cashAmountVal : cashAmountVal;

        await tx.dailyCash.updateMany({
          where: { date: todayAtMidnight },
          data: {
            ...(dailyCashReversal as object),
            closingBalance: { increment: netCashChange },
          },
        });
      }

      await tx.auditLog.create({
        data: {
          action: 'REVERSE',
          entityType: 'TRANSACTION',
          entityId: id,
          performedBy: performedById,
        },
      });

      return { id, status: 'REVERSED' };
    });

    res.json(result);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Reversal failed' });
  }
});

// ─── DELETE /:id ──────────────────────────────────────────────────────────────
router.delete('/:id', authorize(['SUPER_ADMIN', 'OFFICE_STAFF']), async (req, res) => {
  const id = req.params.id as string;
  try {
    await prisma.$transaction(async (tx) => {
      const original = await tx.transaction.findUnique({
        where: { id },
        include: { client: { select: { userId: true } } },
      });
      if (!original) throw new Error('Transaction not found');

      if (original.status === 'COMPLETED') {
        const txDate = new Date(original.createdAt);
        txDate.setHours(0, 0, 0, 0);
        const todayAtMidnight = new Date();
        todayAtMidnight.setHours(0, 0, 0, 0);

        if (txDate.getTime() === todayAtMidnight.getTime()) {
          const dailyCashReversal: Record<string, unknown> = {};
          let cashAmountVal = 0;
          if (original.method === 'CASH' || original.method === 'CASH_BANK') {
            const cAmt = original.method === 'CASH' ? original.amount : (original.cashAmount ?? 0);
            cashAmountVal = cAmt;
            if (original.direction === 'IN') dailyCashReversal.cashIn = { decrement: cAmt };
            else dailyCashReversal.cashOut = { decrement: cAmt };
          }
          if (original.method === 'BANK' || original.method === 'CASH_BANK') {
            const bAmt = original.method === 'BANK' ? original.amount : (original.bankAmount ?? 0);
            if (original.direction === 'IN') dailyCashReversal.bankIn = { decrement: bAmt };
            else dailyCashReversal.bankOut = { decrement: bAmt };
          }

          const netCashChange = original.direction === 'IN' ? -cashAmountVal : cashAmountVal;

          await tx.dailyCash.updateMany({
            where: { date: txDate },
            data: {
              ...(dailyCashReversal as object),
              closingBalance: { increment: netCashChange },
            },
          });
        }
      }

      await tx.ledgerEntry.deleteMany({ where: { transactionId: id } });
      await tx.transaction.delete({ where: { id } });

      // Recalculate remaining entries
      await recalculateLedger(tx, original.client.userId);
    });

    res.json({ message: 'Transaction deleted successfully' });
  } catch (error: any) {
    console.error(error);
    res.status(400).json({ error: error.message || 'Failed to delete transaction' });
  }
});

// ─── PUT /:id ─────────────────────────────────────────────────────────────────
router.put('/:id', authorize(['SUPER_ADMIN', 'OFFICE_STAFF']), async (req, res) => {
  const id = req.params.id as string;
  const { description, agentName, agentPhone, method, bankAccountNumber, bankName, ifscCode, bankReference, companyBankAccount } = req.body;
  try {
    const updated = await prisma.transaction.update({
      where: { id },
      data: {
        description,
        agentName,
        agentPhone,
        method,
        bankAccountNumber,
        bankName,
        ifscCode,
        bankReference,
        companyBankAccount,
      },
      include: {
        client: { include: { user: { select: { firstName: true, lastName: true } } } },
      },
    });
    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: 'Failed to update transaction' });
  }
});

// ─── Helper: recalculate all ledger entries for a client user ────────────────
// Called after a transaction is deleted/reversed to restore correct balances.
async function recalculateLedger(tx: any, userId: string) {
  // Find the client profile for this user to get opening balances
  const profile = await tx.clientProfile.findFirst({
    where: { user: { id: userId } },
    select: {
      openingDebitCash:  true,
      openingDebitBank:  true,
      openingCreditCash: true,
      openingCreditBank: true,
    },
  });

  let debitCash  = profile?.openingDebitCash  ?? 0;
  let debitBank  = profile?.openingDebitBank  ?? 0;
  let creditCash = profile?.openingCreditCash ?? 0;
  let creditBank = profile?.openingCreditBank ?? 0;

  const entries = await tx.ledgerEntry.findMany({
    where: { userId },
    include: { transaction: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });

  for (const entry of entries) {
    if (!entry.transaction) {
      // Opening balance entry — set from profile opening values
      const netBalance = (debitCash + debitBank) - (creditCash + creditBank);
      await tx.ledgerEntry.update({
        where: { id: entry.id },
        data: {
          debitCashAfter:  debitCash,
          debitBankAfter:  debitBank,
          creditCashAfter: creditCash,
          creditBankAfter: creditBank,
          balanceAfter:    netBalance,
        },
      });
      continue;
    }

    const t = entry.transaction;
    let cashPart = 0;
    let bankPart = 0;

    if (t.method === 'CASH') {
      cashPart = t.amount;
    } else if (t.method === 'BANK') {
      bankPart = t.amount;
    } else if (t.method === 'CASH_BANK') {
      cashPart = t.cashAmount ?? 0;
      bankPart = t.bankAmount ?? 0;
    }

    if (t.direction === 'OUT') {
      debitCash = Math.max(0, debitCash - cashPart);
      debitBank = Math.max(0, debitBank - bankPart);
    } else {
      creditCash = Math.max(0, creditCash - cashPart);
      creditBank = Math.max(0, creditBank - bankPart);
    }

    const netBalance = (debitCash + debitBank) - (creditCash + creditBank);

    await tx.ledgerEntry.update({
      where: { id: entry.id },
      data: {
        debitCashAfter:  debitCash,
        debitBankAfter:  debitBank,
        creditCashAfter: creditCash,
        creditBankAfter: creditBank,
        balanceAfter:    netBalance,
      },
    });
  }
}

export default router;
