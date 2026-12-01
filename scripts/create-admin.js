import "dotenv/config";
import { randomBytes, scryptSync } from "node:crypto";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import pg from "pg";

const { Client } = pg;

async function ask(question) {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

function askSecret(question) {
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") {
    throw new Error("Run this command in an interactive terminal so the password can be hidden.");
  }

  stdout.write(question);

  return new Promise((resolve, reject) => {
    let value = "";

    function finish(error) {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      stdout.write("\n");
      if (error) reject(error);
      else resolve(value);
    }

    function onData(chunk) {
      for (const char of chunk.toString("utf8")) {
        if (char === "\u0003") {
          finish(new Error("Cancelled."));
          return;
        }

        if (char === "\r" || char === "\n") {
          finish();
          return;
        }

        if (char === "\u007f" || char === "\b") {
          value = value.slice(0, -1);
        } else if (char >= " ") {
          value += char;
        }
      }
    }

    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
  });
}

function makePasswordHash(password) {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 64).toString("hex");
  return `scrypt$${salt}$${hash}`;
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is missing. Set it in your local .env file.");
  }

  const parsedUrl = new URL(databaseUrl);
  const host = parsedUrl.hostname;
  const isSupabase =
    host.endsWith(".supabase.co") ||
    host.endsWith(".pooler.supabase.com");

  if (!isSupabase) {
    throw new Error(
      `Refusing to run against "${host}". This bootstrap script is intended for your Supabase database.`,
    );
  }

  console.log("");
  console.log("FireWatch initial administrator setup");
  console.log(`Database host: ${host}`);
  console.log(`Database name: ${parsedUrl.pathname.replace(/^\//, "") || "(not specified)"}`);
  console.log("");

  const name = await ask("Administrator name: ");
  const email = (await ask("Administrator email: ")).toLowerCase();
  const designation = "System Administrator";

  if (!name) throw new Error("Administrator name is required.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error("Enter a valid email address.");
  }

  const password = await askSecret("Password (hidden): ");
  if (password.length < 14 || password.length > 128) {
    throw new Error("Use a password between 14 and 128 characters.");
  }

  const confirmPassword = await askSecret("Confirm password (hidden): ");
  if (password !== confirmPassword) {
    throw new Error("The passwords do not match.");
  }

  const confirmation = await ask(
    `Type CREATE ADMIN to create the first admin account in ${host}: `,
  );
  if (confirmation !== "CREATE ADMIN") {
    console.log("Cancelled. No account was created.");
    return;
  }

  const client = new Client({ connectionString: databaseUrl });
  let transactionOpen = false;

  try {
    await client.connect();
    await client.query("BEGIN");
    transactionOpen = true;

    await client.query("SELECT pg_advisory_xact_lock(20261201, 2601)");

    const adminResult = await client.query(
      "SELECT id, email FROM users WHERE role = 'admin' LIMIT 1",
    );

    if (adminResult.rowCount > 0) {
      throw new Error(
        `An administrator already exists (${adminResult.rows[0].email}). No changes were made.`,
      );
    }

    const userResult = await client.query(
      "SELECT id FROM users WHERE lower(email) = $1 LIMIT 1",
      [email],
    );

    if (userResult.rowCount > 0) {
      throw new Error("That email is already registered. No changes were made.");
    }

    const result = await client.query(
      `INSERT INTO users
        (name, email, password_hash, role, designation, district_id, active)
       VALUES ($1, $2, $3, 'admin', $4, NULL, true)
       RETURNING id, name, email, role`,
      [name, email, makePasswordHash(password), designation],
    );

    await client.query("COMMIT");
    transactionOpen = false;

    console.log("");
    console.log("Administrator created successfully.");
    console.log(result.rows[0]);
    console.log("You can now sign in through the application login page.");
  } catch (error) {
    if (transactionOpen) {
      await client.query("ROLLBACK");
    }
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error("");
  console.error(error.message);
  process.exitCode = 1;
});
