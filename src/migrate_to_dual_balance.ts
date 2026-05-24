/**
 * migrate_to_dual_balance.ts
 *
 * One-time migration: converts the old signed-balance ledger model to the new
 * 4-bucket dual-balance model.
 *
 * Reads old fields directly from MongoDB (bypassing Prisma schema),
 * then updates records using the new Prisma client.
 *
 * Run: npx ts-node --compiler-options '{"types":["node"]}' src/migrate_to_dual_balance.ts
 */

import prisma from './utils/db';

async function main() {
  console.log('=== Dual-Balance Migration Starting ===\n');

  // ─── 1. Read all ClientProfile records directly from MongoDB ───────────────
  // We use $runCommandRaw to bypass the Prisma type system and read
  // the old fields that no longer exist in the schema.
  const rawResult = await prisma.$runCommandRaw({
    find: 'ClientProfile',
    filter: {},
    projection: {
      _id: 1,
      userId: 1,
      openingCashBalance: 1,
      openingCashBalanceType: 1,
      openingBankBalance: 1,
      openingBankBalanceType: 1,
    },
  }) as any;

  const rawClients: any[] = rawResult?.cursor?.firstBatch ?? [];
  console.log(`Found ${rawClients.length} client profiles to migrate.\n`);

  let profilesMigrated = 0;

  for (const raw of rawClients) {
    const profileId: string = raw._id?.$oid ?? raw._id;
    const userId: string    = raw.userId?.$oid ?? raw.userId;

    const cashVal: number  = raw.openingCashBalance ?? 0;
    const cashType: string = raw.openingCashBalanceType ?? 'CREDIT';
    const bankVal: number  = raw.openingBankBalance ?? 0;
    const bankType: string = raw.openingBankBalanceType ?? 'CREDIT';

    const openingDebitCash  = cashType === 'DEBIT' ? cashVal : 0;
    const openingCreditCash = cashType === 'CREDIT' ? cashVal : 0;
    const openingDebitBank  = bankType === 'DEBIT' ? bankVal : 0;
    const openingCreditBank = bankType === 'CREDIT' ? bankVal : 0;

    await prisma.clientProfile.update({
      where: { id: profileId },
      data: {
        openingDebitCash,
        openingDebitBank,
        openingCreditCash,
        openingCreditBank,
      },
    });

    // ─── 2. Recalculate LedgerEntry records for this client ─────────────────
    let debitCash  = openingDebitCash;
    let debitBank  = openingDebitBank;
    let creditCash = openingCreditCash;
    let creditBank = openingCreditBank;

    const entries = await prisma.ledgerEntry.findMany({
      where: { userId },
      include: { transaction: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });

    for (const entry of entries) {
      if (!entry.transaction) {
        // Opening balance entry
        const netBalance = (debitCash + debitBank) - (creditCash + creditBank);
        await prisma.ledgerEntry.update({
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

      if (tx.direction === 'OUT') {
        // Debit: business pays client → reduces debit balance
        debitCash = Math.max(0, debitCash - cashPart);
        debitBank = Math.max(0, debitBank - bankPart);
      } else {
        // Credit: client pays business → reduces credit balance
        creditCash = Math.max(0, creditCash - cashPart);
        creditBank = Math.max(0, creditBank - bankPart);
      }

      const netBalance = (debitCash + debitBank) - (creditCash + creditBank);

      await prisma.ledgerEntry.update({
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

    profilesMigrated++;
    const entries_count = entries.length;
    console.log(`  ✓ ${raw.openingCashBalance ?? 0}(${cashType}) cash | ${raw.openingBankBalance ?? 0}(${bankType}) bank → [${openingDebitCash}Dr/${openingCreditCash}Cr cash | ${openingDebitBank}Dr/${openingCreditBank}Cr bank] | ${entries_count} entries`);
  }

  console.log(`\n✓ Migrated ${profilesMigrated} client profiles and their ledger entries.`);
  console.log('\n=== Migration Complete ===');
}

main()
  .catch((err) => {
    console.error('\nMigration failed:', err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
