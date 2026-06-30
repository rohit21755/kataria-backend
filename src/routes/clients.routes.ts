import { Router } from 'express';
import bcrypt from 'bcrypt';
import prisma from '../utils/db';
import { authenticateToken, authorize } from '../middleware/auth.middleware';

const router = Router();

router.use(authenticateToken);
router.use(authorize(['SUPER_ADMIN', 'OFFICE_STAFF', 'FIELD_WORKER']));

// ─── Helper: derive current 4-bucket balances from latest ledger entry ────────
function deriveBalances(
  latestEntry: {
    debitCashAfter: number;
    debitBankAfter: number;
    creditCashAfter: number;
    creditBankAfter: number;
    balanceAfter: number;
  } | null,
  profile: {
    openingDebitCash: number;
    openingDebitBank: number;
    openingCreditCash: number;
    openingCreditBank: number;
  }
) {
  if (latestEntry) {
    const debitCash  = latestEntry.debitCashAfter  ?? 0;
    const debitBank  = latestEntry.debitBankAfter  ?? 0;
    const creditCash = latestEntry.creditCashAfter ?? 0;
    const creditBank = latestEntry.creditBankAfter ?? 0;
    return {
      debitCashBalance:  debitCash,
      debitBankBalance:  debitBank,
      creditCashBalance: creditCash,
      creditBankBalance: creditBank,
      totalDebitBalance:  debitCash + debitBank,
      totalCreditBalance: creditCash + creditBank,
      netBalance: (debitCash + debitBank) - (creditCash + creditBank),
    };
  }
  // No entries yet — use opening balances
  const debitCash  = profile.openingDebitCash  ?? 0;
  const debitBank  = profile.openingDebitBank  ?? 0;
  const creditCash = profile.openingCreditCash ?? 0;
  const creditBank = profile.openingCreditBank ?? 0;
  return {
    debitCashBalance:  debitCash,
    debitBankBalance:  debitBank,
    creditCashBalance: creditCash,
    creditBankBalance: creditBank,
    totalDebitBalance:  debitCash + debitBank,
    totalCreditBalance: creditCash + creditBank,
    netBalance: (debitCash + debitBank) - (creditCash + creditBank),
  };
}

// ─── Helper: recalculate all ledger entries for a client user ─────────────────
async function recalculateLedger(tx: any, userId: string, profileId: string) {
  const profile = await tx.clientProfile.findUnique({
    where: { id: profileId },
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
      // Opening entry — reflects the opening balance at client creation
      const net = (debitCash + debitBank) - (creditCash + creditBank);
      await tx.ledgerEntry.update({
        where: { id: entry.id },
        data: {
          debitCashAfter:  debitCash,
          debitBankAfter:  debitBank,
          creditCashAfter: creditCash,
          creditBankAfter: creditBank,
          balanceAfter:    net,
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
      const cashDebitUsed = Math.min(cashPart, debitCash);
      const bankDebitUsed = Math.min(bankPart, debitBank);
      debitCash  -= cashDebitUsed;
      debitBank  -= bankDebitUsed;
      creditCash += cashPart - cashDebitUsed;
      creditBank += bankPart - bankDebitUsed;
    } else {
      const cashCreditUsed = Math.min(cashPart, creditCash);
      const bankCreditUsed = Math.min(bankPart, creditBank);
      creditCash -= cashCreditUsed;
      creditBank -= bankCreditUsed;
      debitCash  += cashPart - cashCreditUsed;
      debitBank  += bankPart - bankCreditUsed;
    }

    const net = (debitCash + debitBank) - (creditCash + creditBank);
    await tx.ledgerEntry.update({
      where: { id: entry.id },
      data: {
        debitCashAfter:  debitCash,
        debitBankAfter:  debitBank,
        creditCashAfter: creditCash,
        creditBankAfter: creditBank,
        balanceAfter:    net,
      },
    });
  }
}

// ─── GET / ────────────────────────────────────────────────────────────────────
router.get('/', async (req, res) => {
  const jwtUserId = req.user!.userId;
  const jwtRole = req.user!.role;

  try {
    const whereClause = {};
    const clients = await prisma.clientProfile.findMany({
      where: whereClause,
      include: {
        user: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            phone: true,
            ledgerEntries: {
              orderBy: { createdAt: 'desc' },
              take: 1,
            },
          },
        },
        createdByUser: { select: { firstName: true, lastName: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    const formatted = clients.map((client) => {
      const latestLedger = client.user.ledgerEntries[0] ?? null;
      const balances = deriveBalances(latestLedger, client);
      const { ledgerEntries, ...userWithoutLedger } = client.user;

      return {
        ...client,
        user: userWithoutLedger,
        ...balances,
      };
    });

    res.json(formatted);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch clients' });
  }
});

// ─── POST / — Create Client ───────────────────────────────────────────────────
router.post('/', async (req, res) => {
  const {
    firstName,
    lastName,
    phone,
    address,
    idProofType,
    idProofNumber,
    notes,
    type = 'CLIENT',
    fingerprintVerified = false,
    createdById: overrideCreatedById,
    createdAt,
    // New 4-bucket opening balance fields
    openingDebitCash,
    openingDebitBank,
    openingCreditCash,
    openingCreditBank,
    // Legacy field support (backward compat)
    openingCashBalance,
    openingCashBalanceType = 'CREDIT',
    openingBankBalance,
    openingBankBalanceType = 'CREDIT',
  } = req.body;

  const jwtUserId = req.user!.userId;
  const jwtRole = req.user!.role;

  let createdById = jwtUserId;
  if (overrideCreatedById && (jwtRole === 'SUPER_ADMIN' || jwtRole === 'OFFICE_STAFF')) {
    createdById = overrideCreatedById;
  }

  if (!firstName || !phone) {
    return res.status(400).json({ error: 'firstName and phone are required' });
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

  // Resolve opening balance values
  // If new 4-field format provided, use directly; else fall back to legacy type-based format
  let debitCash  = Number(openingDebitCash  ?? 0);
  let debitBank  = Number(openingDebitBank  ?? 0);
  let creditCash = Number(openingCreditCash ?? 0);
  let creditBank = Number(openingCreditBank ?? 0);

  if (openingDebitCash === undefined && openingCreditCash === undefined && openingCashBalance !== undefined) {
    const cashVal = Number(openingCashBalance);
    debitCash  = openingCashBalanceType === 'DEBIT' ? cashVal : 0;
    creditCash = openingCashBalanceType === 'CREDIT' ? cashVal : 0;
  }

  if (openingDebitBank === undefined && openingCreditBank === undefined && openingBankBalance !== undefined) {
    const bankVal = Number(openingBankBalance);
    debitBank  = openingBankBalanceType === 'DEBIT' ? bankVal : 0;
    creditBank = openingBankBalanceType === 'CREDIT' ? bankVal : 0;
  }

  try {
    const result = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          username: `client_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          passwordHash: await bcrypt.hash('client@123', 10),
          role: 'CLIENT',
          firstName,
          lastName: lastName || '',
          phone,
          createdAt: customDate || undefined,
        },
      });

      const client = await tx.clientProfile.create({
        data: {
          userId: user.id,
          type,
          address,
          idProofType,
          idProofNumber,
          notes,
          fingerprintVerified,
          createdById,
          createdAt: customDate || undefined,
          openingDebitCash:  debitCash,
          openingDebitBank:  debitBank,
          openingCreditCash: creditCash,
          openingCreditBank: creditBank,
        },
        include: {
          user: { select: { firstName: true, lastName: true, phone: true } },
        },
      });

      // Create opening ledger entry if any opening balance exists
      const hasOpening = debitCash > 0 || debitBank > 0 || creditCash > 0 || creditBank > 0;
      if (hasOpening) {
        const netBalance = (debitCash + debitBank) - (creditCash + creditBank);
        await tx.ledgerEntry.create({
          data: {
            userId: user.id,
            credit: 0,
            debit:  0,
            debitCashAfter:  debitCash,
            debitBankAfter:  debitBank,
            creditCashAfter: creditCash,
            creditBankAfter: creditBank,
            balanceAfter:    netBalance,
            createdAt: customDate || undefined,
          },
        });
      }

      await tx.auditLog.create({
        data: {
          action: 'CREATE',
          entityType: 'CLIENT',
          entityId: client.id,
          performedBy: createdById,
          details: {
            firstName,
            lastName,
            phone,
            type,
            openingDebitCash:  debitCash,
            openingDebitBank:  debitBank,
            openingCreditCash: creditCash,
            openingCreditBank: creditBank,
          },
          createdAt: customDate || undefined,
        },
      });

      return client;
    });

    res.status(201).json(result);
  } catch (error) {
    console.error(error);
    res.status(400).json({ error: 'Failed to create client' });
  }
});

// ─── GET /:id ─────────────────────────────────────────────────────────────────
router.get('/:id', async (req, res) => {
  try {
    const client = await prisma.clientProfile.findUnique({
      where: { id: req.params.id },
      include: {
        user: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            phone: true,
            ledgerEntries: {
              orderBy: { createdAt: 'desc' },
              take: 1,
            },
          },
        },
        transactions: {
          orderBy: { createdAt: 'desc' },
          take: 20,
          include: {
            performedBy: { select: { firstName: true, lastName: true } },
          },
        },
      },
    });
    if (!client) return res.status(404).json({ error: 'Client not found' });

    const latestLedger = client.user.ledgerEntries[0] ?? null;
    const balances = deriveBalances(latestLedger, client);
    const { ledgerEntries, ...userWithoutLedger } = client.user;

    res.json({
      ...client,
      user: userWithoutLedger,
      ...balances,
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch client' });
  }
});

// ─── PUT /:id — Edit Client (opening balance editable here only) ──────────────
router.put('/:id', authorize(['SUPER_ADMIN', 'OFFICE_STAFF']), async (req, res) => {
  const {
    address,
    idProofType,
    idProofNumber,
    notes,
    fingerprintVerified,
    firstName,
    lastName,
    phone,
    // New 4-bucket opening balance fields
    openingDebitCash,
    openingDebitBank,
    openingCreditCash,
    openingCreditBank,
    // Legacy field support
    openingCashBalance,
    openingCashBalanceType,
    openingBankBalance,
    openingBankBalanceType,
  } = req.body;

  try {
    const updatedClient = await prisma.$transaction(async (tx) => {
      const existingClient = await tx.clientProfile.findUnique({
        where: { id: req.params.id as string },
        include: { user: true },
      });

      if (!existingClient) throw new Error('Client not found');

      const clientUserId = existingClient.userId;

      // Resolve opening balance changes
      let newDebitCash  = existingClient.openingDebitCash;
      let newDebitBank  = existingClient.openingDebitBank;
      let newCreditCash = existingClient.openingCreditCash;
      let newCreditBank = existingClient.openingCreditBank;

      if (openingDebitCash  !== undefined) newDebitCash  = Number(openingDebitCash);
      if (openingDebitBank  !== undefined) newDebitBank  = Number(openingDebitBank);
      if (openingCreditCash !== undefined) newCreditCash = Number(openingCreditCash);
      if (openingCreditBank !== undefined) newCreditBank = Number(openingCreditBank);

      // Legacy support: if old-style fields sent, map them
      if (openingCashBalance !== undefined && openingDebitCash === undefined && openingCreditCash === undefined) {
        const t = openingCashBalanceType ?? 'CREDIT';
        const v = Number(openingCashBalance);
        newDebitCash  = t === 'DEBIT' ? v : 0;
        newCreditCash = t === 'CREDIT' ? v : 0;
      }
      if (openingBankBalance !== undefined && openingDebitBank === undefined && openingCreditBank === undefined) {
        const t = openingBankBalanceType ?? 'CREDIT';
        const v = Number(openingBankBalance);
        newDebitBank  = t === 'DEBIT' ? v : 0;
        newCreditBank = t === 'CREDIT' ? v : 0;
      }

      const client = await tx.clientProfile.update({
        where: { id: req.params.id as string },
        data: {
          address,
          idProofType,
          idProofNumber,
          notes,
          fingerprintVerified,
          openingDebitCash:  newDebitCash,
          openingDebitBank:  newDebitBank,
          openingCreditCash: newCreditCash,
          openingCreditBank: newCreditBank,
          user: {
            update: {
              firstName: firstName !== undefined ? firstName : undefined,
              lastName:  lastName  !== undefined ? lastName  : undefined,
              phone:     phone     !== undefined ? phone     : undefined,
            },
          },
        },
        include: {
          user: { select: { id: true, firstName: true, lastName: true, phone: true } },
        },
      });

      // Manage the opening ledger entry
      const allEntries = await tx.ledgerEntry.findMany({
        where: { userId: clientUserId },
        include: { transaction: true },
        orderBy: { createdAt: 'asc' },
      });

      const openingEntries = allEntries.filter(e => e.transaction === null);
      const hasOpening = newDebitCash > 0 || newDebitBank > 0 || newCreditCash > 0 || newCreditBank > 0;
      const net = (newDebitCash + newDebitBank) - (newCreditCash + newCreditBank);

      if (openingEntries.length > 0) {
        await tx.ledgerEntry.update({
          where: { id: openingEntries[0].id },
          data: {
            debitCashAfter:  newDebitCash,
            debitBankAfter:  newDebitBank,
            creditCashAfter: newCreditCash,
            creditBankAfter: newCreditBank,
            balanceAfter:    net,
          },
        });
        // Delete any duplicate opening entries
        if (openingEntries.length > 1) {
          await tx.ledgerEntry.deleteMany({
            where: { id: { in: openingEntries.slice(1).map(e => e.id) } },
          });
        }
      } else if (hasOpening) {
        await tx.ledgerEntry.create({
          data: {
            userId: clientUserId,
            credit: 0,
            debit:  0,
            debitCashAfter:  newDebitCash,
            debitBankAfter:  newDebitBank,
            creditCashAfter: newCreditCash,
            creditBankAfter: newCreditBank,
            balanceAfter:    net,
            createdAt: existingClient.createdAt,
          },
        });
      }

      // Recalculate all transaction-linked entries
      await recalculateLedger(tx, clientUserId, req.params.id as string);

      await tx.auditLog.create({
        data: {
          action: 'UPDATE',
          entityType: 'CLIENT',
          entityId: client.id,
          performedBy: req.user!.userId,
          details: {
            firstName,
            lastName,
            phone,
            openingDebitCash:  newDebitCash,
            openingDebitBank:  newDebitBank,
            openingCreditCash: newCreditCash,
            openingCreditBank: newCreditBank,
          },
        },
      });

      return client;
    }, {
      maxWait: 20000,
      timeout: 45000,
    });

    res.json(updatedClient);
  } catch (error: any) {
    console.error(error);
    res.status(400).json({ error: error.message || 'Failed to update client' });
  }
});

// ─── GET /:id/transactions ────────────────────────────────────────────────────
router.get('/:id/transactions', async (req, res) => {
  const { id } = req.params;
  try {
    const transactions = await prisma.transaction.findMany({
      where: { clientId: id },
      include: {
        performedBy: { select: { firstName: true, lastName: true } },
        office: { select: { name: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    res.json(transactions);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch transactions' });
  }
});

// ─── DELETE /:id ──────────────────────────────────────────────────────────────
router.delete('/:id', authorize(['SUPER_ADMIN', 'OFFICE_STAFF']), async (req, res) => {
  const id = req.params.id as string;
  try {
    await prisma.$transaction(async (tx) => {
      const client = await tx.clientProfile.findUnique({
        where: { id },
        include: { user: true },
      });

      if (!client) throw new Error('Client not found');

      await tx.ledgerEntry.deleteMany({ where: { userId: client.userId } });

      const txs = await tx.transaction.findMany({ where: { clientId: id } });
      const txIds = txs.map(t => t.id);

      if (txIds.length > 0) {
        await tx.ledgerEntry.deleteMany({ where: { transactionId: { in: txIds } } });
        await tx.transaction.deleteMany({ where: { id: { in: txIds } } });
      }

      await tx.deviceFingerprint.deleteMany({ where: { userId: client.userId } });
      await tx.biometricFingerprint.deleteMany({ where: { userId: client.userId } });
      await tx.clientProfile.delete({ where: { id } });
      await tx.user.delete({ where: { id: client.userId } });
    });

    res.json({ message: 'Client deleted successfully' });
  } catch (error: any) {
    console.error(error);
    res.status(400).json({ error: error.message || 'Failed to delete client' });
  }
});

export default router;
