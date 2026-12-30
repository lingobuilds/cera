# Security Policy

## Local-first data model

Cera stores all memory tablets, archives, activity logs, and optional embedding caches locally on your machine (`~/.cera` and `~/.cache/cera/minilm`).

- The console serves fonts locally. Its API validates the host, checks supplied origins and requires a per-process session header. Writes require JSON. Local programs can fetch the page and its session value. Keep the console on loopback and use a trusted OS account.
- Keyword search and inference run locally. The optional MiniLM installer fetches pinned model files and hash-checked Python wheels. The verification command starts a configured process. Review local agent configurations before running it.
- Cera requests private Unix modes for new directories (0700) and files (0600). Existing permissions and Windows ACLs need separate review. Plaintext homes and their backups are unencrypted. Keep them in private storage.
- Optional encrypted homes use AES-256-GCM with a random 32-byte key in a separate file. Tablets, archive and activity rows, and usage counters are encrypted. Backups retain ciphertext. MiniLM uses an in-memory vector database for encrypted homes. Tablet IDs in filenames, counts, file sizes, timestamps and console discovery metadata remain visible. The original plaintext home survives migration. Encryption does not protect against programs that can read the key, deletion or rollback.
- SHA-256 checks detect accidental changes on rewritten tablets and new archive rows. Anyone with write access can replace checksums. Legacy records can lack checksums. Invalid JSON lines generate warnings during reads and block backup. Preserve originals before recovering from a trusted copy.
- Atomic writes and archive appends sync file contents. Directory sync is skipped on Windows. Keep separate backups for device failure.
- Linked MCP sessions use a configured identity. Unbound clients self-report. Processes sharing a Cera home can access the same files. Use separate accounts and homes for different trust levels.

- `cera sync` uses your own SSH setup and opens no port. Everything the other device sends is validated before it is stored, but a synced device can change or delete your memory, so sync only with devices you trust. `sync/backups` holds plaintext copies from the last three changes, including notes deleted later.

## Reporting a vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities.

Instead, use GitHub's **Private Vulnerability Reporting** under the **Security** tab of this repository (`https://github.com/lingobuilds/cera/security/advisories/new`) with:

- A clear description of the issue and potential impact
- Reproduction steps or a minimal proof of concept
- Your OS, Node.js version, and Cera version
