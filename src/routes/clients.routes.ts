import { Router } from 'express';
import bcrypt from 'bcrypt';
import prisma from '../utils/db';
import { authenticateToken, authorize } from '../middleware/auth.middleware';

const router = Router();

router.use(authenticateToken);
router.use(authorize(['SUPER_ADMIN', 'OFFICE_STAFF', 'FIELD_WORKER']));

router.get('/', async (req, res) => {
  const jwtUserId = req.user!.userId;
  const jwtRole = req.user!.role;

  try {
    const whereClause = jwtRole === 'FIELD_WORKER' ? { createdById: jwtUserId } : {};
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
              take: 1
            }
          }
        },
        createdByUser: { select: { firstName: true, lastName: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    const formatted = clients.map((client) => {
      const latestLedger = client.user.ledgerEntries[0];
      const cashVal = client.openingCashBalance ?? 0;
      const bankVal = client.openingBankBalance ?? 0;
      const cashOpening = client.openingCashBalanceType === 'DEBIT' ? cashVal : -cashVal;
      const bankOpening = client.openingBankBalanceType === 'DEBIT' ? bankVal : -bankVal;

      const currentCashBalance = latestLedger ? (latestLedger.cashBalanceAfter ?? 0) : cashOpening;
      const currentBankBalance = latestLedger ? (latestLedger.bankBalanceAfter ?? 0) : bankOpening;
      const currentBalance = latestLedger ? latestLedger.balanceAfter : (cashOpening + bankOpening);

      const { ledgerEntries, ...userWithoutLedger } = client.user;

      return {
        ...client,
        user: userWithoutLedger,
        currentCashBalance,
        currentBankBalance,
        currentBalance,
      };
    });

    res.json(formatted);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch clients' });
  }
});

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
    openingCashBalance,
    openingCashBalanceType = 'CREDIT',
    openingBankBalance,
    openingBankBalanceType = 'CREDIT',
    openingBalance,
    openingBalanceType = 'CREDIT',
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

  let cashVal = Number(openingCashBalance || 0);
  let cashType = openingCashBalanceType;
  let bankVal = Number(openingBankBalance || 0);
  let bankType = openingBankBalanceType;

  if (openingCashBalance === undefined && openingBankBalance === undefined && openingBalance !== undefined) {
    cashVal = Number(openingBalance);
    cashType = openingBalanceType;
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
          openingCashBalance: cashVal,
          openingCashBalanceType: cashType,
          openingBankBalance: bankVal,
          openingBankBalanceType: bankType,
        },
        include: {
          user: { select: { firstName: true, lastName: true, phone: true } },
        },
      });

      const isCashDebit = cashType === 'DEBIT';
      const isBankDebit = bankType === 'DEBIT';
      const cashBalance = isCashDebit ? cashVal : -cashVal;
      const bankBalance = isBankDebit ? bankVal : -bankVal;
      const totalBalance = cashBalance + bankBalance;

      if (cashVal > 0 || bankVal > 0) {
        await tx.ledgerEntry.create({
          data: {
            userId: user.id,
            credit: 0,
            debit: 0,
            balanceAfter: totalBalance,
            cashBalanceAfter: cashBalance,
            bankBalanceAfter: bankBalance,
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
            openingCashBalance: cashVal,
            openingCashBalanceType: cashType,
            openingBankBalance: bankVal,
            openingBankBalanceType: bankType,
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
              take: 1
            }
          }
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

    const latestLedger = client.user.ledgerEntries[0];
    const cashVal = client.openingCashBalance ?? 0;
    const bankVal = client.openingBankBalance ?? 0;
    const cashOpening = client.openingCashBalanceType === 'DEBIT' ? cashVal : -cashVal;
    const bankOpening = client.openingBankBalanceType === 'DEBIT' ? bankVal : -bankVal;

    const currentCashBalance = latestLedger ? (latestLedger.cashBalanceAfter ?? 0) : cashOpening;
    const currentBankBalance = latestLedger ? (latestLedger.bankBalanceAfter ?? 0) : bankOpening;
    const currentBalance = latestLedger ? latestLedger.balanceAfter : (cashOpening + bankOpening);

    const { ledgerEntries, ...userWithoutLedger } = client.user;

    res.json({
      ...client,
      user: userWithoutLedger,
      currentCashBalance,
      currentBankBalance,
      currentBalance,
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch client' });
  }
});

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
    openingCashBalance,
    openingCashBalanceType,
    openingBankBalance,
    openingBankBalanceType,
    closingCashBalance,
    closingBankBalance,
  } = req.body;

  try {
    const updatedClient = await prisma.$transaction(async (tx) => {
      const existingClient = await tx.clientProfile.findUnique({
        where: { id: req.params.id as string },
        include: { user: true },
      });

      if (!existingClient) {
        throw new Error('Client not found');
      }

      const clientUserId = existingClient.userId;

      // Fetch all entries and filter in JS — Prisma's NOT: { transactionId: null }
      // doesn't reliably work with MongoDB null fields
      const allEntriesForCalc = await tx.ledgerEntry.findMany({
        where: { userId: clientUserId },
        include: { transaction: true },
        orderBy: { createdAt: 'asc' },
      });
      const transactionEntries = allEntriesForCalc.filter(e => e.transaction !== null);

      let netCashTxAmount = 0;
      let netBankTxAmount = 0;

      for (const entry of transactionEntries) {
        if (!entry.transaction) continue;
        const txMethod = entry.transaction.method;
        const txDir = entry.transaction.direction;
        const txAmount = entry.transaction.amount;
        const txCashAmount = entry.transaction.cashAmount ?? 0;
        const txBankAmount = entry.transaction.bankAmount ?? 0;

        let cashPart = 0;
        let bankPart = 0;

        if (txMethod === 'CASH') {
          cashPart = txAmount;
        } else if (txMethod === 'BANK') {
          bankPart = txAmount;
        } else if (txMethod === 'CASH_BANK') {
          cashPart = txCashAmount;
          bankPart = txBankAmount;
        }

        const isCredit = txDir === 'IN';
        netCashTxAmount += isCredit ? cashPart : -cashPart;
        netBankTxAmount += isCredit ? bankPart : -bankPart;
      }

      const existingCashOpening = existingClient.openingCashBalanceType === 'DEBIT' 
        ? existingClient.openingCashBalance 
        : -existingClient.openingCashBalance;
      const existingClosingCash = existingCashOpening + netCashTxAmount;

      const existingBankOpening = existingClient.openingBankBalanceType === 'DEBIT' 
        ? existingClient.openingBankBalance 
        : -existingClient.openingBankBalance;
      const existingClosingBank = existingBankOpening + netBankTxAmount;

      const hasCashOpeningChanged = 
        (openingCashBalance !== undefined && Number(openingCashBalance) !== existingClient.openingCashBalance) ||
        (openingCashBalanceType !== undefined && openingCashBalanceType !== existingClient.openingCashBalanceType);

      let cashVal = existingClient.openingCashBalance;
      let cashType = existingClient.openingCashBalanceType;

      if (hasCashOpeningChanged) {
        cashVal = openingCashBalance !== undefined ? Number(openingCashBalance) : existingClient.openingCashBalance;
        cashType = openingCashBalanceType !== undefined ? openingCashBalanceType : existingClient.openingCashBalanceType;
      } else if (closingCashBalance !== undefined) {
        const desiredClosingCash = Number(closingCashBalance);
        if (Math.abs(desiredClosingCash - existingClosingCash) > 0.01) {
          const requiredOpeningCash = desiredClosingCash - netCashTxAmount;
          cashVal = Math.abs(requiredOpeningCash);
          cashType = requiredOpeningCash >= 0 ? 'CREDIT' : 'DEBIT';
        }
      }

      const hasBankOpeningChanged = 
        (openingBankBalance !== undefined && Number(openingBankBalance) !== existingClient.openingBankBalance) ||
        (openingBankBalanceType !== undefined && openingBankBalanceType !== existingClient.openingBankBalanceType);

      let bankVal = existingClient.openingBankBalance;
      let bankType = existingClient.openingBankBalanceType;

      if (hasBankOpeningChanged) {
        bankVal = openingBankBalance !== undefined ? Number(openingBankBalance) : existingClient.openingBankBalance;
        bankType = openingBankBalanceType !== undefined ? openingBankBalanceType : existingClient.openingBankBalanceType;
      } else if (closingBankBalance !== undefined) {
        const desiredClosingBank = Number(closingBankBalance);
        if (Math.abs(desiredClosingBank - existingClosingBank) > 0.01) {
          const requiredOpeningBank = desiredClosingBank - netBankTxAmount;
          bankVal = Math.abs(requiredOpeningBank);
          bankType = requiredOpeningBank >= 0 ? 'CREDIT' : 'DEBIT';
        }
      }

      const client = await tx.clientProfile.update({
        where: { id: req.params.id as string },
        data: {
          address,
          idProofType,
          idProofNumber,
          notes,
          fingerprintVerified,
          openingCashBalance: cashVal,
          openingCashBalanceType: cashType,
          openingBankBalance: bankVal,
          openingBankBalanceType: bankType,
          user: {
            update: {
              firstName: firstName !== undefined ? firstName : undefined,
              lastName: lastName !== undefined ? lastName : undefined,
              phone: phone !== undefined ? phone : undefined,
            },
          },
        },
        include: {
          user: { select: { id: true, firstName: true, lastName: true, phone: true } },
        },
      });
      // Fetch ALL entries and filter in JS — Prisma's { transactionId: null } 
      // doesn't reliably match null fields in MongoDB
      const allClientEntries = await tx.ledgerEntry.findMany({
        where: { userId: clientUserId },
        include: { transaction: true },
        orderBy: { createdAt: 'asc' },
      });

      const openingLedgers = allClientEntries.filter(e => e.transaction === null);

      const cashBalance = cashType === 'DEBIT' ? cashVal : -cashVal;
      const bankBalance = bankType === 'DEBIT' ? bankVal : -bankVal;
      const totalBalance = cashBalance + bankBalance;

      let openingLedger;
      if (openingLedgers.length > 0) {
        openingLedger = await tx.ledgerEntry.update({
          where: { id: openingLedgers[0].id },
          data: {
            credit: 0,
            debit: 0,
            balanceAfter: totalBalance,
            cashBalanceAfter: cashBalance,
            bankBalanceAfter: bankBalance,
          },
        });

        // Self-heal: Delete ALL duplicate opening ledger entries
        if (openingLedgers.length > 1) {
          const duplicateIds = openingLedgers.slice(1).map(el => el.id);
          await tx.ledgerEntry.deleteMany({
            where: { id: { in: duplicateIds } },
          });
        }
      } else {
        openingLedger = await tx.ledgerEntry.create({
          data: {
            userId: clientUserId,
            credit: 0,
            debit: 0,
            balanceAfter: totalBalance,
            cashBalanceAfter: cashBalance,
            bankBalanceAfter: bankBalance,
            createdAt: existingClient.createdAt,
          },
        });
      }

      let currentRunningCash = cashBalance;
      let currentRunningBank = bankBalance;

      // Re-fetch all entries after duplicate cleanup
      const recalcEntries = await tx.ledgerEntry.findMany({
        where: { userId: clientUserId },
        include: { transaction: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });

      for (const entry of recalcEntries) {
        // Skip opening balance entries (no linked transaction)
        if (!entry.transaction) {
          continue;
        }

        const txMethod = entry.transaction.method;
        const txDir = entry.transaction.direction;
        const txAmount = entry.transaction.amount;
        const txCashAmount = entry.transaction.cashAmount ?? 0;
        const txBankAmount = entry.transaction.bankAmount ?? 0;

        let cashPart = 0;
        let bankPart = 0;

        if (txMethod === 'CASH') {
          cashPart = txAmount;
        } else if (txMethod === 'BANK') {
          bankPart = txAmount;
        } else if (txMethod === 'CASH_BANK') {
          cashPart = txCashAmount;
          bankPart = txBankAmount;
        }

        const isCredit = txDir === 'IN';
        currentRunningCash = isCredit ? currentRunningCash + cashPart : currentRunningCash - cashPart;
        currentRunningBank = isCredit ? currentRunningBank + bankPart : currentRunningBank - bankPart;
        const currentRunningTotal = currentRunningCash + currentRunningBank;

        await tx.ledgerEntry.update({
          where: { id: entry.id },
          data: {
            cashBalanceAfter: currentRunningCash,
            bankBalanceAfter: currentRunningBank,
            balanceAfter: currentRunningTotal,
          },
        });
      }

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
            openingCashBalance: cashVal,
            openingCashBalanceType: cashType,
            openingBankBalance: bankVal,
            openingBankBalanceType: bankType,
            closingCashBalance,
            closingBankBalance,
          },
        },
      });

      return client;
    }, {
      maxWait: 20000,
      timeout: 45000
    });

    res.json(updatedClient);
  } catch (error: any) {
    console.error(error);
    res.status(400).json({ error: error.message || 'Failed to update client' });
  }
});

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

router.delete('/:id', authorize(['SUPER_ADMIN', 'OFFICE_STAFF']), async (req, res) => {
  const id = req.params.id as string;
  try {
    await prisma.$transaction(async (tx) => {
      const client = await tx.clientProfile.findUnique({
        where: { id },
        include: { user: true },
      });

      if (!client) {
        throw new Error('Client not found');
      }

      await tx.ledgerEntry.deleteMany({
        where: { userId: client.userId },
      });

      const txs = await tx.transaction.findMany({
        where: { clientId: id },
      });

      const txIds = txs.map(t => t.id);

      if (txIds.length > 0) {
        await tx.ledgerEntry.deleteMany({
          where: { transactionId: { in: txIds } },
        });
        await tx.transaction.deleteMany({
          where: { id: { in: txIds } },
        });
      }

      await tx.deviceFingerprint.deleteMany({ where: { userId: client.userId } });
      await tx.biometricFingerprint.deleteMany({ where: { userId: client.userId } });

      await tx.clientProfile.delete({
        where: { id },
      });

      await tx.user.delete({
        where: { id: client.userId },
      });
    });

    res.json({ message: 'Client deleted successfully' });
  } catch (error: any) {
    console.error(error);
    res.status(400).json({ error: error.message || 'Failed to delete client' });
  }
});

export default router;
