import prisma from './utils/db';

async function main() {
  console.log('=== Ledger Opening Balance Cleanup ===\n');

  const clients = await prisma.clientProfile.findMany({
    include: { user: true }
  });

  for (const client of clients) {
    const clientUserId = client.userId;
    const name = `${client.user.firstName} ${client.user.lastName}`.trim();

    // Fetch ALL ledger entries for this client
    const allEntries = await prisma.ledgerEntry.findMany({
      where: { userId: clientUserId },
      include: { transaction: true },
      orderBy: { createdAt: 'asc' },
    });

    // Filter in JavaScript for opening balance entries (no linked transaction)
    const openingEntries = allEntries.filter(e => e.transaction === null);
    const txEntries = allEntries.filter(e => e.transaction !== null);

    if (openingEntries.length === 0) {
      continue; // no opening entries, skip silently
    }

    console.log(`\nClient: ${name} (User ID: ${clientUserId})`);
    console.log(`  Total ledger entries: ${allEntries.length}`);
    console.log(`  Opening balance entries found: ${openingEntries.length}`);
    console.log(`  Transaction entries: ${txEntries.length}`);

    const cashOpening = client.openingCashBalanceType === 'DEBIT' ? client.openingCashBalance : -client.openingCashBalance;
    const bankOpening = client.openingBankBalanceType === 'DEBIT' ? client.openingBankBalance : -client.openingBankBalance;
    const totalOpening = cashOpening + bankOpening;

    if (openingEntries.length > 1) {
      // Delete ALL duplicates, keep only the first one
      const duplicateIds = openingEntries.slice(1).map(e => e.id);
      console.log(`  DELETING ${duplicateIds.length} duplicate opening entries: ${duplicateIds.join(', ')}`);
      await prisma.ledgerEntry.deleteMany({
        where: { id: { in: duplicateIds } },
      });
    }

    // Fix the remaining opening entry: zero out credit/debit and set correct balances
    const keepEntry = openingEntries[0];
    console.log(`  UPDATING opening entry ${keepEntry.id}: credit=0, debit=0, cash=${cashOpening}, bank=${bankOpening}, total=${totalOpening}`);
    await prisma.ledgerEntry.update({
      where: { id: keepEntry.id },
      data: {
        credit: 0,
        debit: 0,
        balanceAfter: totalOpening,
        cashBalanceAfter: cashOpening,
        bankBalanceAfter: bankOpening,
      },
    });

    // Recalculate all subsequent transaction entries chronologically
    let runningCash = cashOpening;
    let runningBank = bankOpening;

    // Re-fetch transaction entries in order (excluding the opening entry we just fixed)
    const orderedTxEntries = await prisma.ledgerEntry.findMany({
      where: { userId: clientUserId, id: { not: keepEntry.id } },
      include: { transaction: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });

    for (const entry of orderedTxEntries) {
      if (!entry.transaction) continue;

      const tx = entry.transaction;
      let cashPart = 0;
      let bankPart = 0;

      if (tx.method === 'CASH') {
        cashPart = tx.amount;
      } else if (tx.method === 'BANK') {
        bankPart = tx.amount;
      } else if (tx.method === 'CASH_BANK') {
        cashPart = tx.cashAmount ?? 0;
        bankPart = tx.bankAmount ?? 0;
      }

      const isCredit = tx.direction === 'IN';
      runningCash = isCredit ? runningCash + cashPart : runningCash - cashPart;
      runningBank = isCredit ? runningBank + bankPart : runningBank - bankPart;
      const runningTotal = runningCash + runningBank;

      await prisma.ledgerEntry.update({
        where: { id: entry.id },
        data: {
          cashBalanceAfter: runningCash,
          bankBalanceAfter: runningBank,
          balanceAfter: runningTotal,
        },
      });
    }

    console.log(`  DONE. Final running balance: Cash=${runningCash}, Bank=${runningBank}, Total=${runningCash + runningBank}`);
  }

  console.log('\n=== Cleanup complete! ===');
}

main()
  .catch(console.error)
  .finally(() => prisma.$disconnect());
