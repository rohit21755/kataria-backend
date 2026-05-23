import prisma from './utils/db';

async function main() {
  console.log('=== Fix SHYAM Opening Balance ===\n');

  // Find SHYAM (exact match, not GHANSHYAM)
  const shyam = await prisma.clientProfile.findFirst({
    where: {
      user: { firstName: { equals: 'SHYAM', mode: 'insensitive' } }
    },
    include: { user: true }
  });

  if (!shyam) {
    console.log('SHYAM not found');
    return;
  }

  console.log(`Found: ${shyam.user.firstName} ${shyam.user.lastName} (Profile ID: ${shyam.id})`);
  console.log(`BEFORE: Cash=${shyam.openingCashBalance} (${shyam.openingCashBalanceType}), Bank=${shyam.openingBankBalance} (${shyam.openingBankBalanceType})`);

  // Correct opening values as the user specified
  const correctCash = 42500000;
  const correctBank = 20000000;
  const correctCashType = 'DEBIT';
  const correctBankType = 'DEBIT';

  // Update ClientProfile
  await prisma.clientProfile.update({
    where: { id: shyam.id },
    data: {
      openingCashBalance: correctCash,
      openingCashBalanceType: correctCashType,
      openingBankBalance: correctBank,
      openingBankBalanceType: correctBankType,
    },
  });

  console.log(`AFTER:  Cash=${correctCash} (${correctCashType}), Bank=${correctBank} (${correctBankType})`);

  // Now fix the opening ledger entry and recalculate
  const cashBalance = -correctCash;  // DEBIT = negative
  const bankBalance = -correctBank;  // DEBIT = negative
  const totalBalance = cashBalance + bankBalance;

  const allEntries = await prisma.ledgerEntry.findMany({
    where: { userId: shyam.userId },
    include: { transaction: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });

  const openingEntries = allEntries.filter(e => e.transaction === null);
  const txEntries = allEntries.filter(e => e.transaction !== null);

  console.log(`\nLedger entries: ${allEntries.length} total, ${openingEntries.length} opening, ${txEntries.length} transactions`);

  if (openingEntries.length === 0) {
    console.log('No opening entry found! Creating one...');
    await prisma.ledgerEntry.create({
      data: {
        userId: shyam.userId,
        credit: 0,
        debit: 0,
        balanceAfter: totalBalance,
        cashBalanceAfter: cashBalance,
        bankBalanceAfter: bankBalance,
        createdAt: shyam.createdAt,
      },
    });
  } else {
    // Update the first opening entry
    console.log(`Updating opening entry ${openingEntries[0].id}...`);
    await prisma.ledgerEntry.update({
      where: { id: openingEntries[0].id },
      data: {
        credit: 0,
        debit: 0,
        balanceAfter: totalBalance,
        cashBalanceAfter: cashBalance,
        bankBalanceAfter: bankBalance,
      },
    });

    // Delete any remaining duplicates
    if (openingEntries.length > 1) {
      const dupes = openingEntries.slice(1).map(e => e.id);
      console.log(`Deleting ${dupes.length} duplicate opening entries...`);
      await prisma.ledgerEntry.deleteMany({ where: { id: { in: dupes } } });
    }
  }

  // Recalculate running balances for all transaction entries
  let runningCash = cashBalance;
  let runningBank = bankBalance;

  console.log(`\nRecalculating from opening: Cash=${runningCash}, Bank=${runningBank}, Total=${totalBalance}\n`);

  for (const entry of txEntries) {
    const tx = entry.transaction!;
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

    console.log(`  ${tx.direction} ${tx.method} ₹${tx.amount} → Cash=${runningCash}, Bank=${runningBank}, Total=${runningTotal}`);
  }

  console.log(`\n=== FINAL BALANCE: Cash=${runningCash}, Bank=${runningBank}, Total=${runningCash + runningBank} ===`);
}

main()
  .catch(console.error)
  .finally(() => prisma.$disconnect());
