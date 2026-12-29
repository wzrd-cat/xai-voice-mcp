#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./server.js";

await createServer().connect(new StdioServerTransport());
if (!process.env.XAI_API_KEY) console.error("xai-voice: XAI_API_KEY is not set, so only the documentation will work.");
