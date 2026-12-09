// `npm run create-admin -- --username <name> --display-name "<Name>" [--password <pw>]`
// Creates an ADMIN user (the first one, or an extra one). With no --password it asks for one
// on the terminal without echoing it. Passing a password as an argument is possible for
// scripting but leaves it in your shell history, so prefer the prompt.
import { Writable } from 'node:stream';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { createUserSchema } from '@stockcounter/shared';
import { loadConfig, loadDotEnv } from '../src/config/env.js';
import { createPrismaClient } from '../src/db/client.js';
import { ensureDatabaseMigrated } from '../src/db/migrate.js';
import { AppError } from '../src/errors.js';
import { usersService } from '../src/modules/users/service.js';

function ask(question: string, hidden: boolean): Promise<string> {
  return new Promise((resolve) => {
    let muted = false;
    const output = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        if (!muted) process.stdout.write(chunk);
        callback();
      },
    });
    const rl = createInterface({ input: process.stdin, output, terminal: true });
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
    muted = hidden;
  });
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      username: { type: 'string' },
      'display-name': { type: 'string' },
      password: { type: 'string' },
    },
  });

  const username = values.username ?? (await ask('Username: ', false));
  const displayName = values['display-name'] ?? (await ask('Display name: ', false));
  let password = values.password;
  if (password === undefined) {
    password = await ask('Password (min 8 characters): ', true);
    const again = await ask('Repeat password: ', true);
    if (password !== again) {
      console.error('Passwords do not match.');
      process.exit(1);
    }
  }

  const parsed = createUserSchema.safeParse({ username, displayName, password, role: 'ADMIN' });
  if (!parsed.success) {
    for (const issue of parsed.error.issues) console.error(`- ${issue.path.join('.') || 'input'}: ${issue.message}`);
    process.exit(1);
  }

  loadDotEnv();
  const config = loadConfig();
  ensureDatabaseMigrated(config.databaseUrl);
  const prisma = createPrismaClient(config.databaseUrl);
  try {
    const user = await usersService.createUserFromScript({ config, prisma }, parsed.data, 'cli:create-admin');
    console.log(`Created administrator "${user.username}" (${user.displayName}).`);
  } catch (error) {
    if (error instanceof AppError) {
      console.error(error.message);
      process.exitCode = 1;
    } else {
      throw error;
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
