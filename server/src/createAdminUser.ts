import './env.js';
import { MongoClient } from 'mongodb';
import { hashAdminPassword, isAllowedAdminRole, normalizeAdminEmail } from './services/adminUsers.js';

const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017';
const DB_NAME = process.env.DB_NAME || 'QrPrintDesk';

function argValue(flag: string): string {
  const prefix = `${flag}=`;
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : '';
}

async function main() {
  const email = normalizeAdminEmail(argValue('--email') || process.env.ADMIN_EMAIL || '');
  const password = argValue('--password') || process.env.ADMIN_PASSWORD || '';
  const username = (argValue('--username') || process.env.ADMIN_USERNAME || email.split('@')[0] || 'admin').slice(0, 80);
  const role = String(argValue('--role') || process.env.ADMIN_ROLE || 'SUPER_ADMIN').trim().toUpperCase();

  if (!email || !password) {
    console.error('Usage: npm run admin:create -- --email=you@example.com --password=StrongPass123 [--username=Name] [--role=SUPER_ADMIN]');
    process.exit(1);
  }
  if (!isAllowedAdminRole(role)) {
    console.error(`Invalid role "${role}". Allowed: SUPER_ADMIN, FINANCE_ADMIN, ADMIN`);
    process.exit(1);
  }

  const client = new MongoClient(MONGO_URI);
  await client.connect();
  const db = client.db(DB_NAME);
  const now = new Date();

  const result = await db.collection('admin_users').findOneAndUpdate(
    { email },
    {
      $set: {
        username,
        passwordHash: hashAdminPassword(password),
        role,
        isActive: true,
        updatedAt: now
      },
      $setOnInsert: {
        email,
        createdAt: now
      }
    },
    { upsert: true, returnDocument: 'after' }
  );

  await db.collection('admin_users').createIndex({ email: 1 }, { unique: true });
  await db.collection('admin_sessions').createIndex({ tokenHash: 1 }, { unique: true });
  await db.collection('admin_sessions').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });

  console.log(`Admin user ready: ${result?.value?.email || email} (role=${role})`);
  await client.close();
  process.exit(0);
}

main().catch((err) => {
  console.error('Admin user create failed:', err?.message || err);
  process.exit(1);
});
