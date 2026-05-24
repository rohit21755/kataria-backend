import prisma from './utils/db';

async function main() {
  console.log('=== Full Diagnostic for SHYAM ===\n');

  // Find ALL clients whose firstName contains 'SHYAM'
  const clients = await prisma.clientProfile.findMany({
    where: {
      user: { firstName: { contains: 'SHYAM', mode: 'insensitive' } }
    },
    include: { user: true }
  });

  console.log(`Found ${clients.length} clients matching SHYAM:\n`);
  for (const c of clients) {
    console.log(`  - ${c.user.firstName} ${c.user.lastName} | Profile ID: ${c.id} | User ID: ${c.userId}`);
    console.log(`    Cash: ${c.openingCashBalance} (${c.openingCashBalanceType})`);
    console.log(`    Bank: ${c.openingBankBalance} (${c.openingBankBalanceType})`);
  }

  // For each one, show ledger entries
  for (const c of clients) {
    const name = `${c.user.firstName} ${c.user.lastName}`.trim();
    console.log(`\n${'='.repeat(60)}`);
    console.log(`LEDGER FOR: ${name} (User ID: ${c.userId})`);
    console.log(`${'='.repeat(60)}`);

    const entries = await prisma.ledgerEntry.findMany({
      where: { userId: c.userId },
      include: { transaction: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });

    const cashBal = entries.filter((e: any) => e.transactionId === null).reduce((s: number, e: any) => s + (e.cashBalanceAfter || 0), 0);
    const bankBal = entries.filter((e: any) => e.transactionId === null).reduce((s: number, e: any) => s + (e.bankBalanceAfter || 0), 0);

    const openingEntries = entries.filter((e: any) => e.transaction === null);
    const txEntries = entries.filter((e: any) => e.transaction !== null);

    console.log(`Total entries: ${entries.length} | Opening: ${openingEntries.length} | With transactions: ${txEntries.length}\n`);

    for (const entry of entries) {
      const isOpening = entry.transaction === null;
      const label = isOpening ? '[OPENING]' : `[TX: ${entry.transaction!.direction} ${entry.transaction!.method}]`;
      console.log(`${label} ID: ${entry.id}`);
      console.log(`  date: ${entry.createdAt}`);
      console.log(`  credit: ${entry.credit}, debit: ${entry.debit}`);
      console.log(`  cashAfter: ${entry.cashBalanceAfter}, bankAfter: ${entry.bankBalanceAfter}, totalAfter: ${entry.balanceAfter}`);
      if (entry.transaction) {
        console.log(`  tx amount: ${entry.transaction.amount}, desc: ${entry.transaction.description}`);
      }
      console.log('');
    }
  }
}

main()
  .catch(console.error)
  .finally(() => prisma.$disconnect());
