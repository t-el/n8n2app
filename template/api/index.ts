// Vercel entry point. Schedules run through Vercel Cron (see vercel.json) instead of node-cron.
import { handle } from "@hono/node-server/vercel";
import { createApp } from "../src/app.js";

export default handle(createApp().app);
