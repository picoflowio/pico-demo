import { randomUUID } from "node:crypto";
import { link, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";

const directory = resolve("ignore/refund-reviews");
await mkdir(directory, { recursive: true, mode: 0o700 });

const server = createServer(async (request, response) => {
  if (request.method !== "POST" || request.url !== "/requests") {
    response.writeHead(404).end();
    return;
  }

  let body = "";
  let ticket;
  try {
    for await (const chunk of request) {
      body += chunk;
      if (body.length > 32_768) {
        response.writeHead(413).end();
        return;
      }
    }
    ticket = JSON.parse(body);
  } catch {
    response.writeHead(400).end();
    return;
  }
  if (typeof ticket?.approvalId !== "string" ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(ticket.approvalId)) {
    response.writeHead(400).end();
    return;
  }

  const path = resolve(directory, `${ticket.approvalId}.json`);
  const temporary = resolve(directory, `.${randomUUID()}.pending`);
  try {
    await writeFile(temporary, JSON.stringify(ticket, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    await link(temporary, path);
    console.log(`Refund review queued at ${path}`);
  } catch (error) {
    if (error.code !== "EEXIST") {
      console.error("Could not save the review request.", error);
      response.writeHead(503).end();
      return;
    }
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
  response.writeHead(202).end();
});

server.listen(8011, "127.0.0.1", () => console.log("Refund review worker listening on 127.0.0.1:8011"));
