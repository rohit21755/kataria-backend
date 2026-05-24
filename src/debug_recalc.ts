import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function run() {
  const entries = await prisma.ledgerEntry.findMany({
    where: { userId: '6a1191d8e402f2d9a0ab53a9' },
    include: { transaction: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });

  let currentRunningCash = 42500000;
  let currentRunningBank = 20000000;

  for (const entry of entries) {
    if (!entry.transaction) continue;
    const tx = entry.transaction;
    let cashPart = 0; let bankPart = 0;
    if (tx.method === 'CASH') cashPart = tx.amount;
    else if (tx.method === 'BANK') bankPart = tx.amount;
    
    const isCredit = tx.direction === 'IN';
    currentRunningCash = isCredit ? currentRunningCash + cashPart : currentRunningCash - cashPart;
    currentRunningBank = isCredit ? currentRunningBank + bankPart : currentRunningBank - bankPart;
    
    console.log(`TX: ${tx.amount} ${tx.method} | newCash: ${currentRunningCash} | newBank: ${currentRunningBank} | origCash: ${entry.cashBalanceAfter} | origBank: ${entry.bankBalanceAfter}`);
  }
}
run().finally(() => prisma.$disconnect());
