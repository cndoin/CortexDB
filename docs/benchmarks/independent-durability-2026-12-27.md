# Independent durability review — 2026-12-27

Tested exact core commit `0af4039b72d39449955a33d67bcb1f684316b461` using a clean checkout, compiled CLI, Linux x64, Node v24.24.0 and the installed native SQLite Multiple Ciphers 13.2.0 driver (SQLite 3.54.1). The independent fixtures are separate from the long-running operational soak and the other core validation reports.

- Focused source suite: **78/78 passed**, 0 failed, 0 skipped, covering native whole-file encryption, held WAL readers, backup rotation, malformed receipts, erasure, rollback and key rotation.
- Separate compiled-CLI probe: **11/11 assertion groups passed, 27 actual CLI invocations**. The result JSON contains the actual status and a concise output excerpt for each invocation, with disposable local paths replaced by placeholders.
- The probe first creates a strict replacement chain with synthetic data, takes a pre-erasure backup, confirms chained erasure, and backs up/restores the erased database. Restored erased writes and ID reuse are refused; a separately retained fact survives. The pre-erasure backup still contains the old marker, as explicitly disclosed by the erasure result.
- Destination protections refused existing files, hard links, dangling symlinks, directories, orphan WAL files and an unwritable parent directory, without overwriting those paths. Malformed and unrelated SQLite files were not published. Successful snapshot permissions were mode 0600.
- A plaintext snapshot migrates to whole-file encryption, rotates to another key, backs up and restores under that key, while the original copy remains unchanged. Wrong/missing keys and a tampered ciphertext page were refused without publishing a snapshot.

[Recorded structured evidence](results/independent-durability-0af4039.json)

Re-run (Linux non-root, optional encryption driver installed):
```bash
npm run build:cli
node scripts/verify-independent-durability.mjs
node --import tsx --test tests/{maintenance,backup-retention,storage-integrity-sprint,storage-receipt-sprint,storage-whole-file-backup-sprint,database-connection,erase,import-reserved-id,encryption-wired,key-rotation}.test.ts
```

The script only creates disposable synthetic fixtures in a new temporary directory and removes them on completion. Generated file keys are never printed. A rerun reports its checked-out Git revision; results above are tied to the exact core commit, not automatically attributed to later code changes.

## Limits

This is not a production-load, Windows filesystem, hardware power-loss, physical data-remanence or forensic erasure guarantee. The pre-existing backup remains a separate copy and is untouched. These results cover the recorded CLI and storage paths only. A further independent review also found a legacy erased-request input digest could be guessed from low-entropy synthetic text; that finding is covered by the separate `storage-erased-fingerprint.test.ts` regression and privacy patch, not by the 78/78 result above.
