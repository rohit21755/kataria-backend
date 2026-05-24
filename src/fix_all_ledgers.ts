import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function run() {
  const users = await prisma.user.findMany({
    where: { role: 'CLIENT' }
  });

  for (const user of users) {
    const entries = await prisma.ledgerEntry.findMany({
      where: { userId: user.id },
      include: { transaction: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });

    if (entries.length === 0) continue;

    const openingEntry = entries.find(e => e.transaction === null);
    if (!openingEntry) continue;

    let currentCash = openingEntry.cashBalanceAfter || 0;
    let currentBank = openingEntry.bankBalanceAfter || 0;

    for (const entry of entries) {
      if (!entry.transaction) continue;
      const tx = entry.transaction;
      let cashPart = 0; let bankPart = 0;
      if (tx.method === 'CASH') cashPart = Number(tx.amount);
      else if (tx.method === 'BANK') bankPart = Number(tx.amount);
      else if (tx.method === 'CASH_BANK') {
        cashPart = Number(tx.cashAmount || 0);
        bankPart = Number(tx.bankAmount || 0);
      }
      
      const isCredit = tx.direction === 'IN';
      currentCash = isCredit ? currentCash + cashPart : currentCash - cashPart;
      currentBank = isCredit ? currentBank + bankPart : currentBank - bankPart;
      
      await prisma.ledgerEntry.update({
        where: { id: entry.id },
        data: {
          cashBalanceAfter: currentCash,
          bankBalanceAfter: currentBank,
          balanceAfter: currentCash + currentBank,
        }
      });
    }
  }
  console.log('All ledgers fixed!');
}
run().finally(() => prisma.$disconnect());
