// Design preview: runs the real UI in a plain browser against a fake daemon.
// Open /preview.html?view=home|tabs|split[&dialog=conversations|history|palette|launcher|settings|update|whats-new[&section=Usage]][&update=deb|appimage|aur|whats-new[&auto=0]][&sheet=1].
import type { Conversation, HistoryEvent, Profile, RecentDir, SessionInfo, UpdateState, WorktreeInfo } from "../protocol";

const params = new URLSearchParams(location.search);
const view = params.get("view") ?? "home";
const now = Date.now();
const min = 60_000;
const HOME = "/home/alex";

function session(p: Partial<SessionInfo> & Pick<SessionInfo, "id" | "name" | "agent" | "cwd" | "status">): SessionInfo {
  return {
    argv: [p.agent],
    pid: 4242,
    attention: false,
    detail: null,
    exit_code: null,
    agent_session_id: null,
    created_at_ms: now - 42 * min,
    status_changed_at_ms: now - 2 * min,
    cols: 120,
    rows: 40,
    spec: { agent: p.agent, cwd: p.cwd, profile: p.agent === "claude" ? "Claude" : p.agent },
    worktree: null,
    project: null,
    activity: null,
    last_prompt: null,
    turn_started_ms: null,
    last_turn_ms: null,
    ...p,
  };
}

const sessions: SessionInfo[] = [
  session({
    id: "11111111-1111-4111-8111-111111111111",
    name: "API refactor",
    agent: "claude",
    cwd: `${HOME}/code/shop-api`,
    project: `${HOME}/code/shop-api`,
    status: "working",
    activity: "Edit: src/routes/orders.ts",
    turn_started_ms: now - 80_000,
    last_prompt: "Split the orders router and add pagination to the list endpoint",
    touched_files: [`${HOME}/code/shop-api/src/routes/pagination.ts`, `${HOME}/code/shop-api/src/routes/orders.ts`],
  }),
  session({
    id: "22222222-2222-4222-8222-222222222222",
    name: "shop-api",
    agent: "claude",
    cwd: `${HOME}/code/shop-api.worktrees/fix-auth`,
    project: `${HOME}/code/shop-api`,
    worktree: { path: `${HOME}/code/shop-api.worktrees/fix-auth`, branch: "fix-auth" },
    status: "waiting",
    attention: true,
    detail: "Claude needs your permission to use Bash",
    activity: "Bash: npm run migrate",
    last_prompt: "The login token expires too early, find out why",
    created_at_ms: now - 15 * min,
  }),
  session({
    id: "33333333-3333-4333-8333-333333333333",
    name: "Landing page",
    agent: "agy",
    cwd: `${HOME}/code/website`,
    project: `${HOME}/code/website`,
    status: "idle",
    last_turn_ms: 3 * min + 12_000,
    last_prompt: "Make the pricing section responsive",
    last_reply: "The pricing grid now stacks below 640px, and the cards keep the same height. Preview it on :5173.",
    created_at_ms: now - 3 * 60 * min,
    ports: [5173],
  }),
  session({
    id: "44444444-4444-4444-8444-444444444444",
    name: "notes",
    agent: "custom",
    cwd: `${HOME}/notes`,
    project: `${HOME}/notes`,
    status: "exited",
    exit_code: 0,
    created_at_ms: now - 5 * 60 * min,
  }),
];

const profiles: Profile[] = [
  { name: "Claude", agent: "claude" },
  { name: "Claude Opus", agent: "claude", model: "opus" },
  { name: "agy", agent: "agy" },
  { name: "Shell", agent: "custom", command: ["bash"] },
];
const dirs: RecentDir[] = [
  { path: `${HOME}/code/shop-api`, last_used_ms: now - 10 * min, uses: 30 },
  { path: `${HOME}/code/website`, last_used_ms: now - 3 * 60 * min, uses: 12 },
  { path: `${HOME}/code/mobile-app`, last_used_ms: now - 26 * 60 * min, uses: 8 },
  { path: `${HOME}/code/infra`, last_used_ms: now - 3 * 24 * 60 * min, uses: 5 },
  { path: `${HOME}/notes`, last_used_ms: now - 5 * 60 * min, uses: 3 },
];
const worktrees: WorktreeInfo[] = [
  {
    path: `${HOME}/code/shop-api.worktrees/fix-auth`,
    repo: `${HOME}/code/shop-api`,
    branch: "fix-auth",
    base: "main",
    exists: true,
    changes: 3,
    ahead: 2,
    behind: 0,
    sessions: ["22222222-2222-4222-8222-222222222222"],
    created_at_ms: now - 15 * min,
    error: null,
  },
  {
    path: `${HOME}/code/website.worktrees/dark-mode`,
    repo: `${HOME}/code/website`,
    branch: "dark-mode",
    base: "main",
    exists: true,
    changes: 0,
    ahead: 4,
    behind: 1,
    sessions: [],
    created_at_ms: now - 2 * 24 * 60 * min,
    error: null,
  },
];
const conversations: Conversation[] = [
  ["claude", "Add Stripe webhooks", `${HOME}/code/shop-api`, 50, "main"],
  ["claude", "Why is CI slow on the integration tests?", `${HOME}/code/shop-api`, 26 * 60, "main"],
  ["agy", "Hero section animation", `${HOME}/code/website`, 5 * 60, null],
  ["claude", "Offline sync for the cart", `${HOME}/code/mobile-app`, 2 * 24 * 60, "sync"],
  ["claude", "Terraform: move the DB to a private subnet", `${HOME}/code/infra`, 4 * 24 * 60, "main"],
  ["agy", "Translate the FAQ into French", `${HOME}/code/website`, 6 * 24 * 60, null],
  ["claude", "Push notifications on Android", `${HOME}/code/mobile-app`, 9 * 24 * 60, "main"],
].map(([agent, title, cwd, ago, branch], i) => ({
  agent: agent as Conversation["agent"],
  id: `c0ffee${i}0-0000-4000-8000-000000000000`,
  cwd: cwd as string,
  title: title as string,
  last_active_ms: now - (ago as number) * min,
  branch: branch as string | null,
  recently_active: i === 0,
  open_in: null,
}));
const history: HistoryEvent[] = [
  { at_ms: now - 6 * min, kind: "start", text: "Started claude" },
  { at_ms: now - 5 * min, kind: "prompt", text: "Split the orders router and add pagination to the list endpoint" },
  { at_ms: now - 5 * min + 4000, kind: "tool", text: "Read: src/routes/orders.ts" },
  { at_ms: now - 4 * min, kind: "tool", text: "Grep: limit|offset" },
  { at_ms: now - 3 * min, kind: "tool", text: "Bash: npm test -- orders" },
  { at_ms: now - 2 * min, kind: "waiting", text: "Allow Bash: npm run migrate?" },
  { at_ms: now - 90_000, kind: "done", text: "Turn finished in 3m 40s" },
  { at_ms: now - 80_000, kind: "tool", text: "Edit: src/routes/orders.ts" },
];

// Sample terminal screens.
const E = "\x1b[";
const screens: Record<string, string> = {
  [sessions[0].id]: [
    `${E}38;5;245m╭───────────────────────────────────────────────────────╮${E}0m`,
    `${E}38;5;245m│${E}0m ${E}1mclaude${E}0m  ·  ~/code/shop-api                             ${E}38;5;245m│${E}0m`,
    `${E}38;5;245m╰───────────────────────────────────────────────────────╯${E}0m`,
    "",
    `${E}1m> Split the orders router and add pagination to the list endpoint${E}0m`,
    "",
    `${E}32m●${E}0m I'll start by reading the current router.`,
    "",
    `${E}32m●${E}0m ${E}1mRead${E}0m(src/routes/orders.ts)`,
    `  ⎿  Read 214 lines`,
    "",
    `${E}32m●${E}0m ${E}1mBash${E}0m(npm test -- orders)`,
    `  ⎿  ${E}32m✓${E}0m 18 passed  ${E}38;5;245m(2.1s)${E}0m`,
    "",
    `${E}32m●${E}0m ${E}1mUpdate${E}0m(src/routes/orders.ts)`,
    `  ⎿  Updated with ${E}32m24 additions${E}0m and ${E}31m9 removals${E}0m`,
    `     ${E}38;5;245m41${E}0m ${E}32m+  const limit = Math.min(Number(req.query.limit ?? 20), 100);${E}0m`,
    `     ${E}38;5;245m42${E}0m ${E}32m+  const cursor = req.query.cursor as string | undefined;${E}0m`,
    `     ${E}38;5;245m43${E}0m ${E}31m-  const orders = await db.orders.findMany();${E}0m`,
    "",
    `${E}33m✻${E}0m Editing… ${E}38;5;245m(1m 20s · esc to interrupt)${E}0m`,
  ].join("\r\n"),
  [sessions[1].id]: [
    `${E}1m> The login token expires too early, find out why${E}0m`,
    "",
    `${E}32m●${E}0m The refresh token TTL is read in seconds but set in milliseconds.`,
    `  I need to run the migration that fixes existing tokens.`,
    "",
    `${E}33m╭─ Allow this command? ──────────────────────────╮${E}0m`,
    `${E}33m│${E}0m  npm run migrate                                ${E}33m│${E}0m`,
    `${E}33m│${E}0m  ${E}1m❯ 1. Yes${E}0m                                     ${E}33m│${E}0m`,
    `${E}33m│${E}0m    2. Yes, and don't ask again                  ${E}33m│${E}0m`,
    `${E}33m│${E}0m    3. No                                        ${E}33m│${E}0m`,
    `${E}33m╰────────────────────────────────────────────────╯${E}0m`,
  ].join("\r\n"),
};

function bytes(id: string, text: string): Uint8Array {
  const head = Uint8Array.from(id.replace(/-/g, "").match(/../g)!.map((h) => parseInt(h, 16)));
  const body = new TextEncoder().encode(text);
  const out = new Uint8Array(16 + body.length);
  out.set(head);
  out.set(body, 16);
  return out;
}

let channel: { onmessage: (m: unknown) => void } | null = null;
let callbacks = 0;

// A small project for the files panel.
const SHOP = `${HOME}/code/shop-api`;
const tree: Record<string, [string, boolean, boolean?][]> = {
  [SHOP]: [["node_modules", true, true], ["src", true], ["test", true], [".env", false, true], [".gitignore", false], ["package.json", false], ["README.md", false]],
  [`${SHOP}/src`]: [["db", true], ["routes", true], ["app.ts", false], ["server.ts", false]],
  [`${SHOP}/src/routes`]: [["orders.ts", false], ["pagination.ts", false], ["users.ts", false]],
  [`${SHOP}/src/db`]: [["client.ts", false], ["schema.ts", false]],
  [`${SHOP}/test`]: [["orders.test.ts", false], ["users.test.ts", false]],
  "/tmp/claude-1000/s/658869307828/scratchpad": [["shots", true], ["notes-0.2.0.txt", false], ["run.sh", false]],
  "/tmp/claude-1000/s/658869307828/scratchpad/shots": [["before.png", false], ["after.png", false]],
};
// Claude's own folders for a conversation (the files panel's last section).
const claudeFolders = [
  { label: "Scratchpad", hint: "Files claude made for itself", path: "/tmp/claude-1000/s/658869307828/scratchpad" },
  { label: "Session files", hint: "Background task output, pasted pictures", path: `/tmp/claude-1000/-home-alex-code-shop-api/4f1c` },
  { label: "Memory", hint: "What claude remembers of this project", path: `${HOME}/.claude/projects/-home-alex-code-shop-api/memory` },
];
const gitChanges = [
  { path: `${SHOP}/src/routes/orders.ts`, status: " M" },
  { path: `${SHOP}/src/routes/pagination.ts`, status: "??" },
  { path: `${SHOP}/test/orders.test.ts`, status: " M" },
  { path: `${SHOP}/package.json`, status: "M " },
];

const SHOP_README = `<p align="center"><img src="docs/logo.png" width="120"></p>

# shop-api

[![CI](https://github.com/alex/shop-api/actions/workflows/ci.yml/badge.svg)](https://github.com/alex/shop-api/actions)

The HTTP API behind the shop: products, carts, orders and payments. Node 22, PostgreSQL 16.

## Running it

\`\`\`sh
npm install
docker compose up -d db
npm run dev
\`\`\`

The API listens on port 3000. See [the API reference](docs/api.md) for every endpoint.

## Tests

- \`npm test\`: unit tests
- \`npm run test:e2e\`: against a real database

## Deploying

Tags \`v*\` deploy to production through the **Deploy** workflow.
`;

// The GitHub view of shop-api (&github=pulls|issues|roadmap|actions opens it).
// &viewer=: someone else signed in (the overview puts other issues forward).
const ghRepo = { name: "alex/shop-api", url: "https://github.com/alex/shop-api", visibility: "PRIVATE", default_branch: "main", viewer: params.get("viewer") ?? "alex" };
const ghDay = (n: number) => {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const ghAgo = (min: number) => new Date(Date.now() - min * 60_000).toISOString().replace(/\.\d+Z$/, "Z");
// Avatar addresses, and pictures for them (&avatars=off: none, the initials show).
const ghFaces = Object.fromEntries(["alex", "sam", "kim"].map((l, i) => [l, `https://avatars.githubusercontent.com/u/${i + 1}?s=64&v=4`]));
function ghPicture(login: string): string {
  const [a, b] = { alex: ["#f6a35b", "#c2410c"], sam: ["#7dd3fc", "#1d4ed8"], kim: ["#c4b5fd", "#7e22ce"] }[login] ?? ["#999", "#555"];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x2="1" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs><rect width="64" height="64" fill="url(#g)"/><circle cx="32" cy="25" r="11" fill="#fff" opacity=".85"/><path d="M12 58c3-13 12-19 20-19s17 6 20 19z" fill="#fff" opacity=".85"/></svg>`;
  return `data:image/svg+xml;base64,${btoa(svg)}`;
}
const ghPull = (o: Record<string, unknown>) => ({
  avatars: ghFaces,
  url: "https://github.com/alex/shop-api/pull/1", author: "alex", fork: false, draft: false, base: "main", updated_at: ghAgo(12),
  additions: 120, deletions: 30, changed_files: 4, comments: 0, checks: "passing", failed_checks: [], pending_checks: 0,
  passed_checks: 3, review: "none", review_requested: false, reviews: [], open_threads: [], ...o,
});
// What was done from the view (comments, answers, a merge), applied to what is read next.
const ghDone: { number: number; action: any }[] = [];
function ghApply(number: number, item: any) {
  for (const { action: a } of ghDone.filter((d) => d.number === number)) {
    const at = new Date().toISOString();
    const thread = item.threads?.find((t: any) => t.id === a.thread);
    if (a.do === "comment") item.timeline.push({ kind: "comment", author: "alex", at, body: a.body, url: "https://github.com" });
    if (a.do === "reply") thread.comments.push({ author: "alex", at, body: a.body });
    if (a.do === "resolve") thread.resolved = a.resolved;
    if (a.do === "review")
      item.timeline.push({ kind: "review", author: "alex", at, body: a.body, state: a.verdict === "approve" ? "APPROVED" : "CHANGES_REQUESTED", url: null });
    if (a.do === "merge") Object.assign(item, { state: "MERGED", merge: null });
  }
  return item;
}
// What pull request #25 changes.
const ghFiles = [
  {
    path: "src/routes/orders.ts", from: null, status: "modified", additions: 17, deletions: 11,
    patch: `@@ -78,20 +78,19 @@ export function ordersRouter(db: Database) {
   const router = new Router();
 
   router.get("/orders", async (req, res) => {
-    const limit = Number(req.query.limit ?? 500);
-    const page = Number(req.query.page ?? 0);
+    const limit = Number(req.query.limit ?? 20);
+    const after = req.query.after ? parseCursor(req.query.after) : null;
     const shop = req.shop.id;
 
-    // Every order, then the page asked for.
-    const orders = await db.orders.all({ shop });
-    const slice = orders.slice(page * limit, (page + 1) * limit);
-    res.json({ orders: slice, total: orders.length });
+    const orders: Order[] = [];
+    for await (const order of db.orders.after(shop, after, limit)) orders.push(order);
+    const cursor = orders.length === limit ? orders[orders.length - 1].id : null;
+    res.json({ orders, cursor });
   });
 
   router.get("/orders/:id", async (req, res) => {
     const order = await db.orders.get(req.params.id);
     if (!order) return res.status(404).end();
     res.json(order);
   });
@@ -104,9 +103,13 @@ export function ordersRouter(db: Database) {
 
 /** Orders with a status, the latest first. */
 async function byStatus(db: Database, shop: string, status: Status) {
-  const all = await db.orders.all({ shop });
-  return all.filter((o) => o.status === status);
+  const found: Order[] = [];
+  for await (const order of db.orders.after(shop, null, Infinity)) {
+    // Filtered here until the query knows about the status.
+    if (order.status === status) found.push(order);
+  }
+  return found;
 }
 
 export type OrdersRouter = ReturnType<typeof ordersRouter>;`,
  },
  {
    path: "src/db/orders.sql", from: null, status: "added", additions: 6, deletions: 0,
    patch: "@@ -0,0 +1,6 @@\n+-- One page of a shop's orders, the latest first.\n+SELECT * FROM orders\n+WHERE shop_id = $1\n+  AND ($2::timestamptz IS NULL OR created_at < $2)\n+ORDER BY created_at DESC\n+LIMIT $3;\n\\ No newline at end of file",
  },
  { path: "src/db/cursor.ts", from: "src/util/cursor.ts", status: "renamed", additions: 0, deletions: 0, patch: null },
  { path: "package-lock.json", from: null, status: "modified", additions: 97, deletions: 19, patch: "@@ -1,3 +1,3 @@\n {\n-  \"version\": \"1.3.0\",\n+  \"version\": \"1.4.0\",\n   \"lockfileVersion\": 3" },
];
const ghPages: Record<string, unknown> = {
  pulls: {
    page: "pulls",
    total: 5,
    pulls: [
      ghPull({
        number: 25, title: "Orders: stream the list instead of loading it", branch: "issue-22-orders-list-times-out",
        updated_at: ghAgo(6), comments: 1, review: "changes_requested", reviews: [{ login: "sam", state: "CHANGES_REQUESTED" }],
        checks: "failing", failed_checks: [{ name: "test (22)", conclusion: "FAILURE", url: "https://github.com", title: "2 tests failed" }], passed_checks: 3,
        open_threads: [
          { path: "src/routes/orders.ts", line: 88, author: "sam", body: "The cursor should be opaque, not the raw id." },
          { path: "src/routes/orders.ts", line: 112, author: "sam", body: "This still reads the whole table when `status` is set:\nthe filter runs after the query." },
          { path: "src/db/orders.sql", line: 4, author: "kim", body: "An index on (shop_id, created_at) would make this one cheap." },
        ],
      }),
      ghPull({
        number: 23, title: "Auth: refresh tokens before they expire", branch: "fix-auth", updated_at: ghAgo(12), unread_since: ghAgo(12), comments: 5,
        additions: 312, deletions: 41, changed_files: 6, checks: "failing", passed_checks: 2, review: "changes_requested",
        failed_checks: [{ name: "test", conclusion: "FAILURE", url: "https://github.com/alex/shop-api/actions/runs/1/job/2", title: "1 test failed: auth::refresh_wraps" }],
        reviews: [{ login: "sam", state: "CHANGES_REQUESTED" }],
        open_threads: [
          { path: "src/auth/refresh.ts", line: 212, author: "sam", body: "This retries forever when the refresh token itself has expired. Give up after one try?" },
          { path: "src/auth/session.ts", line: 40, author: "sam", body: "Could this read the expiry from the token instead of a second request?" },
        ],
      }),
      ghPull({ number: 24, title: "Orders: paginate the list endpoint", branch: "orders-v2", updated_at: ghAgo(70), comments: 2, review: "approved", reviews: [{ login: "sam", state: "APPROVED" }] }),
      ghPull({ number: 21, title: "Move the database client to a pool", branch: "db-pool", draft: true, updated_at: ghAgo(190), checks: "pending", pending_checks: 2, passed_checks: 1 }),
      ghPull({ number: 19, title: "Docs: the API's error codes", branch: "docs-errors", author: "sam", updated_at: ghAgo(1500), unread_since: ghAgo(1500), comments: 1, review_requested: true, review: "required" }),
    ],
  },
  issues: {
    page: "issues",
    total: 5,
    issues: [
      { number: 22, title: "Orders list times out with more than 10k orders", url: "https://github.com/alex/shop-api/issues/22", body: "GET /orders takes 30 s and times out once a shop has more than 10k orders. It loads every order, then paginates in memory.\n\nSteps: create 10k orders, call GET /orders?limit=20.", author: "sam", created_at: ghAgo(2900), updated_at: ghAgo(60), comments: 3, labels: [{ name: "bug", color: "d73a4a" }, { name: "orders", color: "1d76db" }], milestone: "1.4", milestone_due_on: "2027-01-15T00:00:00Z", milestone_number: 3, assignees: ["alex"], start: ghDay(-6), end: ghDay(1) },
      { number: 20, title: "Rate limit the login endpoint", url: "https://github.com/alex/shop-api/issues/20", body: "", author: "alex", created_at: ghAgo(5800), updated_at: ghAgo(300), comments: 0, labels: [{ name: "security", color: "e99695" }], milestone: "1.4", milestone_due_on: "2027-01-15T00:00:00Z", milestone_number: 3, assignees: ["alex"], start: ghDay(-2), end: ghDay(3) },
      { number: 18, title: "Search products by name", url: "https://github.com/alex/shop-api/issues/18", body: "", author: "alex", created_at: ghAgo(10000), updated_at: ghAgo(900), comments: 1, labels: [{ name: "feature", color: "a2eeef" }], milestone: null, assignees: [], start: ghDay(-1), end: ghDay(6) },
      { number: 17, title: "Webhooks for order status changes", url: "https://github.com/alex/shop-api/issues/17", body: "", author: "sam", created_at: ghAgo(12000), updated_at: ghAgo(2000), comments: 6, labels: [{ name: "feature", color: "a2eeef" }], milestone: "Later", milestone_number: 4, assignees: ["sam"], start: ghDay(-3), end: ghDay(4) },
      { number: 15, title: "README: how to run the tests locally", url: "https://github.com/alex/shop-api/issues/15", body: "", author: "sam", created_at: ghAgo(20000), updated_at: ghAgo(5000), comments: 0, labels: [{ name: "docs", color: "0075ca" }], milestone: null, assignees: [] },
    ],
  },
  roadmap: {
    page: "roadmap",
    milestones: [
      { title: "1.4", url: "https://github.com/alex/shop-api/milestone/3", due_on: `${ghDay(8)}T00:00:00Z`, open: 5, closed: 4 },
      { title: "Later", url: "https://github.com/alex/shop-api/milestone/4", due_on: null, open: 5, closed: 0 },
    ],
    projects: [
      {
        title: "shop-api roadmap",
        url: "https://github.com/users/alex/projects/1",
        avatars: ghFaces,
        id: "PVT_preview",
        start_field: { id: "F_start", name: "Start date" },
        end_field: { id: "F_target", name: "Target date" },
        issue_start_field: { id: "IF_start", name: "Start date" },
        issue_end_field: { id: "IF_target", name: "Target date" },
        columns: [
          { name: "Todo", color: "GRAY", items: [
            { kind: "issue", number: 20, title: "Rate limit the login endpoint", url: "https://github.com/alex/shop-api/issues/20", state: "OPEN", assignees: ["alex"], id: "I20", issue_id: "ISSUE20", milestone: "1.4", start: ghDay(-2), end: ghDay(3) },
            { kind: "issue", number: 18, title: "Search products by name", url: "https://github.com/alex/shop-api/issues/18", state: "OPEN", assignees: ["sam"], id: "I18", issue_id: "ISSUE18", milestone: "Later" },
            { kind: "draft", number: null, title: "Look at a CDN for product pictures", url: null, state: null, id: "I_cdn" },
          ] },
          { name: "In progress", color: "BLUE", items: [
            { kind: "issue", number: 22, title: "Orders list times out with more than 10k orders", url: "https://github.com/alex/shop-api/issues/22", state: "OPEN", assignees: ["alex"], id: "I22", issue_id: "ISSUE22", milestone: "1.4", start: ghDay(-6), end: ghDay(1) },
          ] },
          { name: "In review", color: "YELLOW", items: [
            { kind: "pull", number: 23, title: "Auth: refresh tokens before they expire", url: "https://github.com/alex/shop-api/pull/23", state: "OPEN", id: "I23", iteration: { title: "Sprint 4", start: ghDay(-1), duration: 14 } },
            { kind: "pull", number: 24, title: "Orders: paginate the list endpoint", url: "https://github.com/alex/shop-api/pull/24", state: "OPEN", assignees: ["alex", "kim"], id: "I24", milestone: "1.4", start: ghDay(4), end: ghDay(9) },
          ] },
          { name: "Done", color: "PURPLE", items: [
            { kind: "issue", number: 12, title: "Health check endpoint", url: "https://github.com/alex/shop-api/issues/12", state: "CLOSED", id: "I12", issue_id: "ISSUE12", milestone: "1.3", end: ghDay(-9) },
          ] },
        ],
      },
    ],
    projects_error: null,
  },
  actions: {
    page: "actions",
    runs: [
      { id: 5, workflow: "CI", title: "Auth: refresh tokens before they expire", branch: "fix-auth", event: "pull_request", status: "completed", conclusion: "failure", url: "https://github.com/alex/shop-api/actions/runs/5", started_at: ghAgo(14), duration_secs: 192 },
      { id: 4, workflow: "CI", title: "Move the database client to a pool", branch: "db-pool", event: "pull_request", status: "in_progress", conclusion: null, url: "https://github.com/alex/shop-api/actions/runs/4", started_at: ghAgo(3), duration_secs: null },
      { id: 3, workflow: "CI", title: "Orders: paginate the list endpoint", branch: "orders-v2", event: "pull_request", status: "completed", conclusion: "success", url: "https://github.com/alex/shop-api/actions/runs/3", started_at: ghAgo(72), duration_secs: 251 },
      { id: 2, workflow: "Deploy", title: "Release 1.3.0", branch: "v1.3.0", event: "push", status: "completed", conclusion: "success", url: "https://github.com/alex/shop-api/actions/runs/2", started_at: ghAgo(2000), duration_secs: 405 },
      ...Array.from({ length: 9 }, (_, i) => ({
        id: 100 + i, workflow: i % 3 ? "CI" : "Dependencies", title: i % 3 ? "Health check reports the database" : "Weekly update", branch: "main", event: "push", status: "completed",
        conclusion: i === 4 ? "failure" : "success", url: "https://github.com", started_at: ghAgo(3000 + i * 900), duration_secs: 240 - i * 9,
      })),
    ],
    releases: [
      { name: "1.3.0", tag: "v1.3.0", url: "https://github.com/alex/shop-api/releases/tag/v1.3.0", notes: "Orders you can filter\n\n- **Orders**: filtered by status, in the query.\n- **Webhooks** are signed.\n\n### Fixed\n- Totals were rounded twice.", latest: true, draft: false, prerelease: false, published_at: ghAgo(1990) },
      { name: "1.2.1", tag: "v1.2.1", url: "https://github.com/alex/shop-api/releases/tag/v1.2.1", notes: "- Login failed with a `+` in the email.", latest: false, draft: false, prerelease: false, published_at: ghAgo(15000) },
    ],
    unreleased: {
      tag: "v1.3.0",
      branch: "main",
      more: false,
      commits: [
        { hash: "9c1e2f0", subject: "Orders: an index on created_at", unpushed: true },
        { hash: "41aa7d3", subject: "Health check reports the database", unpushed: false },
      ],
    },
  },
};

function reply(request: { method: string; params?: Record<string, unknown> }): unknown {
  switch (request.method) {
    case "usage": {
      const t = (input: number, output: number, cache_write: number, cache_read: number) => ({ input, output, cache_write, cache_read });
      const h = 3600_000;
      return {
        kind: "usage",
        agents: [
          {
            agent: "claude",
            today: t(810, 329_300, 1_200_000, 58_500_000),
            week: t(15_700, 5_600_000, 23_500_000, 1_300_000_000),
            limits: {
              five_hour: { used_percent: params.get("limits") === "high" ? 93.4 : 21.2, resets_at_ms: Date.now() + 2.7 * h },
              seven_day: { used_percent: params.get("limits") === "high" ? 74 : 20.4, resets_at_ms: Date.now() + 98 * h },
              live: true,
            },
            note: null,
          },
          { agent: "agy", today: t(0, 0, 0, 0), week: t(118_900, 14_700, 0, 143_300), limits: null, note: null },
        ],
      };
    }
    case "session_folders":
      return { kind: "folders", folders: claudeFolders };
    case "read_file": {
      const path = String(request.params?.path ?? "");
      if (path.endsWith("/README.md") && params.get("gh") === "slow") return new Promise(() => {});
      if (path.endsWith("/README.md")) return { kind: "file", text: SHOP_README, size: SHOP_README.length, truncated: false };
      return { kind: "file", text: `// ${path}\n`, size: 10, truncated: false };
    }
    case "list_dir": {
      const entries = (tree[request.params!.path as string] ?? []).map(([name, dir, ignored]) => ({ name, dir, ignored: !!ignored }));
      return { kind: "dir", entries, truncated: false };
    }
    case "git_changes":
      return { kind: "git_changes", root: SHOP, changes: gitChanges };
    case "list_sessions":
      return { kind: "sessions", sessions };
    case "attach": {
      const id = request.params!.session as string;
      const text = screens[id] ?? `${E}38;5;245m$ ${E}0m`;
      setTimeout(() => channel?.onmessage(bytes(id, `\x1b[2J\x1b[H${text}`)), 50);
      return { kind: "ok" };
    }
    case "list_profiles":
      return { kind: "profiles", profiles };
    case "recent_dirs":
      return { kind: "dirs", dirs };
    case "list_worktrees":
      return { kind: "worktrees", worktrees };
    case "list_conversations":
      return { kind: "conversations", conversations };
    case "history":
      return { kind: "history", events: history };
    case "repo_info": {
      const path = String(request.params?.path ?? "");
      if (!path.includes("shop-api")) return { kind: "repo", repo: null };
      const root = `${HOME}/code/shop-api`;
      return {
        kind: "repo",
        repo: {
          root,
          toplevel: root,
          head: "main",
          branches: ["main", "fix-auth", "orders-v2"],
          web_url: "https://github.com/alex/shop-api",
        },
      };
    }
    case "github": {
      const page = request.params!.page as string;
      // &gh=slow: no answer (the skeletons); &gh=error: gh signed out.
      if (params.get("gh") === "slow") return new Promise(() => {});
      if (params.get("gh") === "error") throw new Error("gh is not signed in to GitHub: run gh auth login in a terminal");
      return { kind: "github", repo: ghRepo, data: ghPages[page] };
    }
    case "github_issue": {
      const n = request.params!.number as number;
      type Summary = { number: number; title: string; url: string; body: string; author: string; created_at: string;
        labels: { name: string; color: string }[]; assignees: string[]; milestone: string | null };
      const i = (ghPages.issues as { issues: Summary[] }).issues.find((x) => x.number === n);
      if (!i) throw new Error(`issue #${n} was not found`);
      return new Promise((done) =>
        setTimeout(
          () =>
            done({
              kind: "github_issue",
              issue: ghApply(n, {
                ...i, state: "OPEN", state_reason: null, avatars: ghFaces,
                pulls: n === 22 ? [{ kind: "pull", number: 25, title: "Orders: stream the list instead of loading it", url: "https://github.com/alex/shop-api/pull/25", state: "OPEN", assignees: [] }] : [],
                timeline: [
                  { kind: "comment", author: "sam", at: ghAgo(60 * 30), body: "Reproduced on staging: 31 s for a shop with 12k orders.", url: "https://github.com" },
                  { kind: "state", author: "alex", at: ghAgo(60 * 29), state: "closed" },
                  { kind: "state", author: "sam", at: ghAgo(60 * 28), state: "reopened" },
                  { kind: "comment", author: "alex", at: ghAgo(60 * 27), body: "Taking it. The fix is to page **in the query**, with a cursor.", url: "https://github.com" },
                  ...(n === 22 ? [{ kind: "reference", author: "alex", at: ghAgo(60 * 26), pull: true, number: 25, title: "Orders: stream the list instead of loading it", url: "https://github.com/alex/shop-api/pull/25", state: "OPEN" }] : []),
                ],
                more_events: 0,
              }),
            }),
          300,
        ),
      );
    }
    case "github_rerun":
      return { kind: "ok" };
    case "github_set_dates":
      // &plan=fail: GitHub refuses (the card goes back).
      if (params.get("plan") === "fail") throw new Error("Pastre may not change GitHub projects yet: run gh auth refresh -s project in a terminal");
      return new Promise((done) => setTimeout(() => done({ kind: "ok" }), 300));
    case "github_avatars": {
      if (params.get("avatars") === "off") return { kind: "github_avatars", images: {} };
      const asked = request.params!.avatars as { login: string }[];
      return new Promise((done) =>
        setTimeout(() => done({ kind: "github_avatars", images: Object.fromEntries(asked.map((a) => [a.login, ghPicture(a.login)])) }), 400),
      );
    }
    case "github_act": {
      const { number, action } = request.params as { number: number; action: { body?: string } };
      // A text with "fail" in it: GitHub refuses.
      if (action.body?.includes("fail")) return { kind: "error", message: "gh: Validation Failed (HTTP 422)" };
      return new Promise((done) =>
        setTimeout(() => {
          ghDone.push({ number, action });
          done({ kind: "ok" });
        }, 500),
      );
    }
    case "github_pull": {
      if (params.get("gh") === "slowpull") return new Promise(() => {});
      const n = request.params!.number as number;
      type Summary = { number: number; title: string; author: string; branch: string; base: string; draft: boolean; review: string;
        reviews: { login: string; state: string }[]; open_threads: { path: string; line: number; author: string; body: string }[];
        failed_checks: { name: string; title: string; url: string }[]; additions: number; deletions: number; changed_files: number; pending_checks: number };
      const p = (ghPages.pulls as { pulls: Summary[] }).pulls.find((x) => x.number === n)!;
      return {
        kind: "github_pull",
        pull: ghApply(n, {
          ...p, url: `https://github.com/alex/shop-api/pull/${n}`, state: "OPEN", created_at: ghAgo(60 * 26), commits: 4,
          body: "Closes #22.\n\nThe list endpoint loaded every order and paginated in memory. It now streams them from a cursor:\n\n- `GET /orders?after=<cursor>&limit=20`\n- the cursor is the last order's `created_at` and id\n- a new index on `(shop_id, created_at)`\n\n```sql\nCREATE INDEX orders_shop_created ON orders (shop_id, created_at);\n```\n\n<!-- template -->\nTested on a copy of production with 40k orders: **30 s → 80 ms**.\n\n- [x] Cursor in the query\n- [x] Index on `(shop_id, created_at)`\n- [ ] Tests\n  - [x] unit\n  - [ ] end to end, with a shop of **40k orders** and the filters of the list, so that the line is long enough to go on the next one\n- [ ] Release note",
          labels: [{ name: "orders", color: "1f6feb" }, { name: "perf", color: "d29922" }],
          assignees: ["alex"], mergeable: n === 25 ? "CONFLICTING" : "MERGEABLE", review_requests: ["kim"],
          checks: [
            ...p.failed_checks.map((c) => ({ name: c.name, state: "failed", url: c.url, title: c.title, workflow: "CI", run_id: 1, started_at: ghAgo(40), completed_at: ghAgo(37) })),
            ...(p.pending_checks ? [{ name: "e2e", state: "pending", url: "https://github.com", title: null, workflow: "CI", started_at: ghAgo(4), completed_at: null }] : []),
            { name: "lint", state: "passed", url: "https://github.com", title: null, workflow: "CI", started_at: ghAgo(40), completed_at: ghAgo(39.4) },
            { name: "build", state: "passed", url: "https://github.com", title: null, workflow: "CI", started_at: ghAgo(40), completed_at: ghAgo(37.8) },
            ...(n === 24 ? ["Web end-to-end tests", "Mobile CI", "Dependencies"].map((name, i) => ({ name, state: "passed", url: "https://github.com", title: null, workflow: "CI", started_at: ghAgo(40), completed_at: ghAgo(35 + i) })) : []),
            { name: "deploy-preview", state: "skipped", url: null, title: null, workflow: "CI" },
            ...[38, 30, 12].map((m) => ({ name: "notify", state: "passed", url: "https://github.com", title: null, workflow: "Teams notifications", started_at: ghAgo(m), completed_at: ghAgo(m - 0.08) })),
          ],
          timeline: [
            { kind: "commit", author: "alex", at: ghAgo(60 * 26), hash: "a1c93e0", subject: "Orders: read the list from a cursor" },
            { kind: "commit", author: "alex", at: ghAgo(60 * 25), hash: "4be2d11", subject: "Add the (shop_id, created_at) index" },
            { kind: "comment", author: "kim", at: ghAgo(60 * 20), body: "Nice. Does the mobile app send `limit`? It used to ask for 500 at once.", url: "https://github.com" },
            { kind: "comment", author: "alex", at: ghAgo(60 * 19), body: "It does, capped at 100 now.\nLeft to do:\n- [x] cap it\n- [ ] tell the mobile team", url: "https://github.com" },
            { kind: "review", author: "sam", at: ghAgo(60 * 3), state: "CHANGES_REQUESTED", body: "Close, a few things on the cursor and the status filter.", url: "https://github.com" },
            { kind: "commit", author: "alex", at: ghAgo(40), hash: "9f0e7b2", subject: "Filter by status in the query" },
          ],
          more_events: 0,
          avatars: ghFaces,
          threads: [
            ...p.open_threads.map((t, i) => ({ id: `T${i}`, can_reply: true, can_resolve: true, path: t.path, line: t.line, resolved: false, outdated: false,
              comments: [{ author: t.author, at: ghAgo(60 * 3), body: t.body }] })),
            { id: "T9", can_reply: true, can_resolve: true, path: "src/routes/orders.ts", line: null, resolved: true, outdated: true, comments: [
              { author: "sam", at: ghAgo(60 * 20), body: "Typo: `ordres`." }, { author: "alex", at: ghAgo(60 * 19), body: "Fixed." }] },
          ],
          head: "9f0e7b2", mine: p.author === "alex",
          merge: { methods: ["squash", "merge"], state: p.draft ? "DRAFT" : n === 25 ? "DIRTY" : "UNSTABLE", deletes_branch: true },
        }),
      };
    }
    case "github_run": {
      const id = request.params!.run_id as number;
      const run = (ghPages.actions as { runs: { id: number; status: string; conclusion: string | null }[] }).runs.find((r) => r.id === id)!;
      const job = (n: number, name: string, state: string, secs: number, title: string | null = null) => ({
        id: id * 10 + n, name, state, title, url: "https://github.com", run_id: id,
        started_at: secs ? new Date(now - secs * 1000).toISOString() : null, completed_at: state === "pending" ? null : new Date(now).toISOString(),
      });
      const last = run.status !== "completed" ? job(2, "build", "pending", 65, "Build the server") : job(2, "build", "passed", 132);
      const test = run.status !== "completed" ? job(3, "test", "pending", 0) : job(3, "test", run.conclusion === "failure" ? "failed" : "passed", 180, run.conclusion === "failure" ? "Run npm test" : null);
      return new Promise((done) => setTimeout(() => done({ kind: "github_run", jobs: [job(1, "lint", "passed", 36), last, test, job(4, "deploy-preview", "skipped", 0)] }), 300));
    }
    case "github_job_log":
      return new Promise((done) =>
        setTimeout(
          () => done({ kind: "github_job_log", log: "FAIL  tests/auth.test.ts\n  ✕ refresh_wraps (412 ms)\n\n    expect(received).toBe(expected)\n\n    Expected: 200\n    Received: 401\n\nTests: 1 failed, 47 passed, 48 total\nProcess completed with exit code 1." }),
          500,
        ),
      );
    case "github_diff": {
      if (params.get("gh") === "slowdiff") return new Promise(() => {});
      return { kind: "github_diff", files: ghFiles, more: false };
    }
    case "shell":
      return { kind: "shell", chosen: null, login: "/bin/bash", available: ["/bin/bash", "/usr/bin/zsh", "/usr/bin/fish"] };
    case "remote": {
      // &remote=off|missing|down|nohttps|ready|published (default) ; &pairing=1 shows a code.
      const r = params.get("remote") ?? "published";
      const now = Date.now();
      return {
        kind: "remote",
        remote: {
          enabled: r !== "off",
          port: 7458,
          error: null,
          pairing: params.get("pairing") ? { code: "K7QM-4XTD", expires_ms: now + 9.5 * 60_000 } : null,
          devices:
            r === "published"
              ? [
                  { id: "a1", name: "iPhone · Safari", paired_ms: now - 3 * 86400_000, last_seen_ms: now, connections: 1, push: true },
                  { id: "b2", name: "Linux · Firefox", paired_ms: now - 9 * 86400_000, last_seen_ms: now - 5 * 3600_000, connections: 0, push: false },
                ]
              : [],
          tailscale: {
            installed: r !== "missing",
            running: !["missing", "down"].includes(r),
            dns_name: "laptop.tail1234.ts.net",
            https: r !== "nohttps",
            url: r === "published" ? "https://laptop.tail1234.ts.net" : null,
            error: null,
          },
        },
      };
    }
    // ?update=appimage|deb|aur: a newer release is downloaded; ?update=whats-new: one was just installed.
    case "update": {
      const kind = params.get("update");
      const release = {
        version: "0.2.0",
        date: "2026-12-17T14:02:14+00:00",
        notes: [
          "AgentsHub is now Pastre",
          "Occitan for “the shepherd”. Your sessions, settings and paired phones come along.",
          "",
          "- **Updates by themselves**: installed the next time Pastre starts, with no password.",
          "- **From your phone**: a notification when a version is ready, and a button to install it.",
          "- **What's new**: the notes before installing, and once after each update.",
          "- **New commands**: `pastre` and `pastred`; `ahub` works through 0.2.",
          "- On Arch, `pastre-bin` replaces `agentshub-bin`.",
          "",
          "### Fixed",
          "- An agent's own listening socket no longer shows up as a dev server.",
        ].join("\n"),
      };
      const state: UpdateState = {
        current: kind === "whats-new" ? "0.2.0" : "0.1.9",
        kind: kind === "appimage" || kind === "aur" ? kind : "deb",
        available: kind && kind !== "whats-new" ? release : null,
        phase: { phase: kind && kind !== "whats-new" ? "ready" : "idle" },
        check: true,
        auto: params.get("auto") !== "0",
        last_installed: kind === "whats-new" ? release : null,
      };
      return { kind: "update", state };
    }
    case "agy_hooks":
      return { kind: "integration", installed: true, path: "~/.gemini/config/hooks.json" };
    case "worktree":
      return {
        kind: "worktree",
        worktree: { ...worktrees[0], pull: { number: 19, review: true, head: "9f0e7b2" } },
        message: "Preview: up to date",
      };
    case "create":
      // What would have been started, for the checks run on this page.
      (window as unknown as { created?: unknown }).created = request.params;
      return { kind: "error", message: "Preview: no daemon" };
    case "kill":
    case "remove":
      return { kind: "error", message: "Preview: no daemon" };
    default:
      return { kind: "ok" };
  }
}

const settings = {
  notifications: true,
  notify_waiting: true,
  notify_finished: true,
  notify_crashed: true,
  close_to_tray: true,
  tray_hint_shown: true,
  editor: "",
  usage_hidden: [],
  gpu: true,
};

(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
  transformCallback: () => ++callbacks,
  unregisterCallback: () => {},
  convertFileSrc: (p: string) => p,
  async invoke(cmd: string, args: Record<string, unknown> = {}) {
    switch (cmd) {
      case "subscribe":
        channel = args.channel as typeof channel;
        setTimeout(() => {
          channel?.onmessage({ kind: "daemon_connected", version: "preview" });
          channel?.onmessage({ kind: "sessions", sessions });
        }, 0);
        return null;
      case "daemon_request":
        return reply(args.request as never);
      case "get_settings":
      case "set_settings":
        return settings;
      default:
        return null;
    }
  },
};

// &calm: no pull request open, no session on the project's GitHub work.
if (params.has("calm")) Object.assign(ghPages.pulls as object, { pulls: [], total: 0 });

// &github=…: a session working on issue #22.
if ((params.get("github") || params.get("mgithub")) && !params.has("calm")) {
  sessions.push(
    session({
      id: "66666666-6666-4666-8666-666666666666",
      name: "Orders timeout",
      agent: "claude",
      cwd: `${HOME}/code/shop-api.worktrees/issue-22-orders-list-times-out`,
      project: `${HOME}/code/shop-api`,
      worktree: { path: `${HOME}/code/shop-api.worktrees/issue-22-orders-list-times-out`, branch: "issue-22-orders-list-times-out" },
      status: "idle",
      last_turn_ms: 120_000,
    }),
  );
  // &reviewing: another one reviews #19, which moved since.
  if (params.has("reviewing")) {
    const path = `${HOME}/code/shop-api.worktrees/review-19`;
    sessions.push(
      session({
        id: "77777777-7777-4777-8777-777777777777",
        name: "Review #19 Docs: the API's error codes",
        agent: "claude",
        cwd: path,
        project: `${HOME}/code/shop-api`,
        worktree: { path, branch: "review-19", pull: { number: 19, review: true, head: "1111111111aa" } },
        status: "idle",
      }),
    );
  }
}

// ?many=1: a busy day, eight tabs.
if (params.get("many")) {
  const extra: [string, SessionInfo["agent"], SessionInfo["status"], string | null][] = [
    ["Mobile cart", "claude", "working", "Bash: npm run test:e2e"],
    ["infra plan", "claude", "idle", null],
    ["Docs FAQ", "agy", "working", "Edit: content/faq.md"],
    ["db shell", "custom", "idle", null],
  ];
  extra.forEach(([name, agent, status, activity], i) =>
    sessions.push(
      session({
        id: `5555555${i}-5555-4555-8555-555555555555`,
        name,
        agent,
        status,
        activity,
        cwd: `${HOME}/code/${i % 2 ? "website" : "shop-api"}`,
        project: `${HOME}/code/${i % 2 ? "website" : "shop-api"}`,
        last_prompt: i === 0 ? "Les tests e2e du panier échouent sur mobile, regarde pourquoi et corrige" : null,
        turn_started_ms: status === "working" ? now - 40_000 : null,
        last_turn_ms: status === "idle" ? 95_000 : null,
      }),
    ),
  );
}

// Layout for the requested view.
// &keep=1: what the last load left, as after a restart.
if (!params.get("keep")) localStorage.clear();
const [a, b] = sessions;
if (view === "tabs" || view === "split") {
  const tab = (id: string) => ({ id: `t-${id}`, root: { kind: "leaf", session: id }, focus: id });
  const first =
    view === "split"
      ? {
          id: "t-split",
          root: { kind: "split", dir: "row", ratio: 0.55, a: { kind: "leaf", session: a.id }, b: { kind: "leaf", session: b.id } },
          focus: a.id,
        }
      : tab(a.id);
  const rest = sessions.slice(view === "split" ? 2 : 1).map((s) => tab(s.id));
  const tabs = [first, ...rest];
  localStorage.setItem("pastre.layout", JSON.stringify({ tabs, active: a.id }));
}
if (params.get("theme")) localStorage.setItem("pastre.theme", params.get("theme")!);
if (params.get("sidebar") === "0") localStorage.setItem("pastre.sidebar", "0");
if (params.get("files")) localStorage.setItem("pastre.files", "1");
// ?mobile=1: the phone layout (&open=N shows the Nth session).
if (params.get("mobile")) localStorage.setItem("pastre.uiLayout", "mobile");
if (params.get("fit") === "0") localStorage.setItem("pastre.mobileFit", "0");
// ?usage=0: the sidebar's usage block closed (its gauge button off).
localStorage.setItem("pastre.usageOpen", params.get("usage") === "0" ? "0" : "1");

if (params.get("many")) {
  type Column = { items: Record<string, unknown>[] };
  const { columns } = (ghPages.roadmap as { projects: { columns: Column[] }[] }).projects[0];
  for (let i = 0; i < 60; i++) {
    const from = i * 3 - 100;
    const done = from < -20;
    columns[done ? 3 : i % 3].items.push({
      kind: "issue", number: 100 + i, title: `Card ${i + 1} of a long roadmap, with a title that goes on`, url: `https://github.com/alex/shop-api/issues/${100 + i}`,
      state: done ? "CLOSED" : "OPEN", assignees: i % 4 === 3 ? [] : [["alex", "sam", "kim"][i % 3]], id: `M${i}`, issue_id: `MISSUE${i}`,
      milestone: done ? "1.3" : i < 45 ? "1.4" : "Later", start: ghDay(from), end: ghDay(from + 1 + (i % 12)),
    });
  }
}

await import("../main");

if (params.get("open")) {
  const { useApp } = await import("../store");
  setTimeout(() => useApp.getState().activate(sessions[Number(params.get("open"))].id), 300);
}

if (params.get("github")) {
  const [{ useApp }, { openGitHub }] = await Promise.all([import("../store"), import("../actions")]);
  setTimeout(() => {
    useApp.getState().activate(sessions[0].id);
    openGitHub(SHOP);
    const label = { overview: "Overview", issues: "Issues", pulls: "Pull requests", roadmap: "Roadmap", actions: "Actions" }[params.get("github")!];
    setTimeout(() => {
      const tab = [...document.querySelectorAll<HTMLButtonElement>(".gh-pages button")].find((b) => label && b.textContent?.startsWith(label));
      tab?.click();
      // &calendar=1: the roadmap's board as a timeline (&many=1: with sixty more cards).
      if (params.get("calendar"))
        setTimeout(() => {
          [...document.querySelectorAll<HTMLButtonElement>(".gh-segmented button")].find((b) => b.textContent?.includes("Timeline"))?.click();
        }, 300);
      // &issue=N: that issue, read whole.
      if (params.get("issue"))
        setTimeout(() => {
          const row = [...document.querySelectorAll<HTMLButtonElement>(".gh-row-title.link, .gh-band-title")].find((b) =>
            b.textContent?.includes(`#${params.get("issue")}`),
          );
          row?.click();
        }, 300);
      // &pr=N: that pull request, read whole.
      if (params.get("pr"))
        setTimeout(() => {
          const row = [...document.querySelectorAll<HTMLButtonElement>(".gh-row-title.link, .gh-band-title")].find((b) =>
            b.textContent?.includes(`#${params.get("pr")}`),
          );
          row?.click();
          // &changes=1: what it changes.
          if (params.get("changes"))
            setTimeout(() => document.querySelector<HTMLButtonElement>(".gh-pr-views button:last-child")?.click(), 300);
        }, 300);
    }, 300);
  }, 300);
}

// &sheet=1: the update dialog as the phone shows it, over the desktop layout.
if (params.get("sheet")) {
  const [{ createElement }, { createRoot }, { UpdateDialog }] = await Promise.all([
    import("react"),
    import("react-dom/client"),
    import("../components/UpdateDialog"),
  ]);
  const host = document.body.appendChild(document.createElement("div"));
  createRoot(host).render(createElement(UpdateDialog, { sheet: true }));
}

// &mgithub=<page label>: the phone's GitHub layer for shop-api.
if (params.get("mgithub")) {
  const [{ createElement }, { createRoot }, { MobileGitHub }] = await Promise.all([
    import("react"),
    import("react-dom/client"),
    import("../components/MobileGitHub"),
  ]);
  const host = document.body.appendChild(document.createElement("div"));
  host.style.cssText = "position: fixed; inset: 0; z-index: 50; display: flex; flex-direction: column";
  createRoot(host).render(createElement(MobileGitHub, { project: SHOP, onClose: () => {} }));
  setTimeout(() => {
    const tab = [...host.querySelectorAll<HTMLButtonElement>(".gh-pages button")].find((b) =>
      b.textContent?.startsWith(params.get("mgithub")!),
    );
    tab?.click();
    if (params.get("pick")) setTimeout(() => host.querySelectorAll<HTMLButtonElement>(".gh-row-title.link")[Number(params.get("pick"))]?.click(), 300);
    if (params.get("changes")) setTimeout(() => host.querySelector<HTMLButtonElement>(".gh-pr-views button:last-child")?.click(), 700);
    if (params.get("calendar"))
      setTimeout(() => [...host.querySelectorAll<HTMLButtonElement>(".gh-segmented button")].find((b) => b.textContent?.includes("Timeline"))?.click(), 300);
  }, 600);
}

// &mfiles=<tab>: the phone's files view of the first session (tab: changes, folder, claude).
if (params.get("mfiles")) {
  const [{ createElement }, { createRoot }, { MobileFiles }] = await Promise.all([
    import("react"),
    import("react-dom/client"),
    import("../components/MobileFiles"),
  ]);
  const host = document.body.appendChild(document.createElement("div"));
  host.style.cssText = "position: fixed; inset: 0; z-index: 50";
  createRoot(host).render(createElement(MobileFiles, { info: sessions[0], onClose: () => {} }));
  setTimeout(() => {
    const tab = [...host.querySelectorAll<HTMLButtonElement>("[role=tab]")].find(
      (b) => b.textContent?.toLowerCase().startsWith(params.get("mfiles")!),
    );
    tab?.click();
  }, 600);
}

const dialog = params.get("dialog");
if (dialog) {
  const { useApp } = await import("../store");
  setTimeout(() => {
    if (dialog === "conversations") useApp.setState({ conversationsOpen: true });
    if (dialog === "history") useApp.setState({ historyFor: a.id });
    if (dialog === "launcher") useApp.setState({ launcherOpen: true });
    if (dialog === "palette") useApp.setState({ paletteOpen: true });
    if (dialog === "shortcuts") useApp.setState({ shortcutsOpen: true });
    if (dialog === "settings") useApp.setState({ settingsOpen: true });
    if (dialog === "update") useApp.setState({ updateDialog: "offer" });
    if (dialog === "whats-new") useApp.setState({ updateDialog: "whats-new" });
  }, 300);
  // &section=Notifications: open Settings on that section.
  const section = params.get("section");
  if (section)
    setTimeout(() => {
      const buttons = [...document.querySelectorAll<HTMLButtonElement>(".settings-nav button")];
      buttons.find((b) => b.textContent === section)?.click();
    }, 500);
}
