#!/usr/bin/env node
/**
 * Lists the open account deletions and marks a part outside the database as done. Prints request ids, issue numbers,
 * report ids, Resend email ids and the number of open push ids, never an account id, a push id or a statistics key.
 *
 *   npm run account-deletions -- list
 *   npm run account-deletions -- done <request id> github_copies|statistics|push_ids
 */
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { MongoDbAccessor } from "../db/mongo-db-accessor.js";
import { MongoDbConnector } from "../db/mongo-db-connector.js";
import { safeErrorType } from "../lib/errors.js";
import { AccountDeletionPart } from "../models/account-deletion.js";
import { AccountDeletionRepository } from "../repositories/account-deletion-repo.js";
import { productAnalyticsDeletionRequestIdSchema } from "../types/product-analytics.js";

const commandSchema = z.union([
  z.tuple([z.literal("list")]),
  z.tuple([z.literal("done"), productAnalyticsDeletionRequestIdSchema, z.enum(AccountDeletionPart)]),
]);

export async function runAccountDeletions(input: {
  args: string[];
  env: NodeJS.ProcessEnv;
  print: (line: string) => void;
}): Promise<number> {
  const command = commandSchema.safeParse(input.args);
  const connectionString = input.env.MONGODB_URI;
  if (!command.success || !connectionString) {
    input.print(
      "Usage: account-deletions list | done <request id> github_copies|statistics|push_ids (needs MONGODB_URI)",
    );
    return 1;
  }

  const connector = new MongoDbConnector({ connectionString, clientOptions: { appName: "sesori-account-deletions" } });
  try {
    const repo = new AccountDeletionRepository(new MongoDbAccessor(connector));
    const [action, requestId, part] = command.data;
    if (action === "list") {
      for (const request of await repo.listOpen()) {
        input.print(JSON.stringify(request));
      }
      return 0;
    }

    if (!(await repo.finishPart({ requestId, part, at: new Date() }))) {
      input.print("Not marked: no such request, or the server is not done with its database yet.");
      return 1;
    }
    input.print("Marked as done.");
    return 0;
  } catch (error) {
    input.print(`Account deletions command failed: ${safeErrorType({ error })}`);
    return 1;
  } finally {
    await connector.close();
  }
}

const entrypoint = process.argv[1];
if (entrypoint && import.meta.url === pathToFileURL(entrypoint).href) {
  process.exitCode = await runAccountDeletions({
    args: process.argv.slice(2),
    env: process.env,
    print: (line) => console.log(line),
  });
}
