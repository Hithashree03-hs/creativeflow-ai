import readline from "node:readline/promises";
import bcrypt from "bcryptjs";
import { env } from "../config/env.js";

async function main(): Promise<void> {
  let password = process.argv[2];
  if (!password) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    try {
      password = await rl.question("Enter evaluator password (min 12 chars recommended): ");
    } finally {
      rl.close();
    }
  }

  const trimmed = password?.trim() ?? "";
  if (trimmed.length < 8) {
    console.error("Password must be at least 8 characters (12+ recommended for production).");
    process.exit(1);
  }

  const hash = await bcrypt.hash(trimmed, env.bcryptRounds);
  console.log(hash);
}

void main();
