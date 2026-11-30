// Local smoke test: creates and removes only its own uniquely named chapter.
import { SQL } from "bun";
import type Stripe from "stripe";
import { bookAuthorPath, bookChapterPath, bookPath } from "../src/lib/book";
import { processBookWebhook } from "../src/lib/bookPayments.server";
import { sql } from "../src/lib/db.server";
const db = new SQL(
  process.env.DATABASE_URL ||
    `postgres://${encodeURIComponent(process.env.POSTGRES_USER || "postgres")}:${encodeURIComponent(process.env.POSTGRES_PASSWORD || "postgres")}@${process.env.POSTGRES_HOST || "postgres"}:${process.env.POSTGRES_PORT || 5432}/${process.env.POSTGRES_DB || "postgres"}`,
);
const origin = "http://localhost:3000";
const slug = `smoke-${Date.now()}`;
let cookie = "";
let topicId = "";
let readerId = "";
const assert = (ok: unknown, label: string) => {
  if (!ok) throw new Error(label);
};
async function action(data: object, authenticated = true) {
  const r = await fetch(`${origin}/api/obj/book`, {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      ...(authenticated ? { Cookie: cookie } : {}),
    },
    body: JSON.stringify(data),
  });
  return { response: r, data: await r.json() };
}
try {
  const login = await action({
    action: "login",
    key:
      process.env.BOOK_AUTHOR_KEY || process.env.EL_KEY || process.env.TS_KEY,
  });
  assert(login.response.ok, "author login");
  cookie = login.response.headers.get("set-cookie")!.split(";")[0];
  const made = await action({
    action: "createChapter",
    title: "Smoke chapter",
    slug,
  });
  assert(made.response.ok, "create chapter");
  const chapterId = made.data.chapterId;
  const settings = await db`SELECT slug FROM book_settings`;
  const book = settings[0].slug;
  const chapterPath = `/b/${book}/c${slug}/`;
  const authorPath = `/b/${book}/w`;
  const draftPath = `${authorPath}?draft=${chapterId}`;
  const rows = await db`SELECT topic_id FROM chapters WHERE id=${chapterId}`;
  topicId = rows[0].topic_id;
  assert(bookAuthorPath(book, chapterId) === draftPath, "canonical draft URL");
  const authorIndex = await fetch(origin + authorPath, {
    headers: { Cookie: cookie },
  });
  assert(
    authorIndex.ok && (await authorIndex.text()).includes(`href="${draftPath}"`),
    "author workspace links to the draft",
  );
  const authorPage = await fetch(origin + draftPath, {
    headers: { Cookie: cookie },
  });
  assert(
    authorPage.ok,
    `author draft page ${authorPage.status}: ${(await authorPage.text()).slice(-2500)}`,
  );
  const drafts =
    await db`SELECT revision FROM chapter_drafts WHERE chapter_id=${chapterId}`;
  assert(drafts.length, "initialize draft");
  const perspectiveId = crypto.randomUUID();
  const text = `Private smoke text ${slug}`;
  const draft = {
    title: "Smoke chapter",
    position: 999,
    free: false,
    perspectives: [{ id: perspectiveId, text }],
  };
  const saved = await action({
    action: "saveDraft",
    chapterId,
    revision: drafts[0].revision,
    draft,
  });
  assert(saved.response.ok, "save draft");
  const denied = await action(
    { action: "saveDraft", chapterId, revision: saved.data.revision, draft },
    false,
  );
  assert(!denied.response.ok, "reject anonymous edit");
  const conflict = await action({
    action: "saveDraft",
    chapterId,
    revision: drafts[0].revision,
    draft,
  });
  assert(!conflict.response.ok, "reject stale save");
  const before =
    await db`SELECT id FROM perspectives WHERE id=${perspectiveId}`;
  assert(!before.length, "draft not published");
  const published = await action({
    action: "publish",
    chapterId,
    revision: saved.data.revision,
  });
  assert(published.response.ok, `publish: ${JSON.stringify(published.data)}`);
  assert(bookChapterPath(book, slug) === chapterPath, "canonical chapter URL");
  const landing = await fetch(origin + bookPath(book));
  assert(
    (await landing.text()).includes(`href="${chapterPath}"`),
    "book links to its chapter",
  );
  for (const [oldPath, newPath] of [
    [`/${book}/c/${slug}`, chapterPath],
    [`/c/${slug}`, chapterPath],
    [`/b/${book}/write?draft=${chapterId}`, draftPath],
    [`/${book}/write?draft=${chapterId}`, draftPath],
    [`/${book}/w?draft=${chapterId}`, draftPath],
    [`/${book}/sign-in?token=smoke`, `${bookPath(book)}/sign-in?token=smoke`],
    [
      `/${book}/checkout/return?session_id=smoke`,
      `${bookPath(book)}/checkout/return?session_id=smoke`,
    ],
  ]) {
    const response = await fetch(origin + oldPath, { redirect: "manual" });
    const location = response.headers.get("location");
    assert(
      response.status >= 300 && response.status < 400,
      `redirect ${oldPath}`,
    );
    assert(
      location && new URL(location, origin).href === origin + newPath,
      `destination for ${oldPath}`,
    );
  }
  for (const path of [
    chapterPath,
    `/t/${slug}`,
    `/p/${perspectiveId}`,
    `/api/t/${slug}`,
    `/api/p/${perspectiveId}/prompt`,
  ]) {
    const r = await fetch(origin + path);
    const body = await r.text();
    assert(!body.includes(text), `paid text leaked: ${path}`);
  }
  const readers =
    await db`INSERT INTO book_readers(email) VALUES (${slug + "@example.test"}) RETURNING id`;
  readerId = readers[0].id;
  const { createHash } = await import("node:crypto");
  const readerToken = crypto.randomUUID();
  await db`INSERT INTO book_reader_sessions(hash,reader_id,expires_at) VALUES (${createHash("sha256").update(readerToken).digest("hex")},${readerId},NOW()+INTERVAL '1 hour')`;
  const orders =
    await db`INSERT INTO book_orders(reader_id,amount_minor,paid) VALUES (${readerId},500,true) RETURNING id`;
  const paidPage = await fetch(origin + chapterPath, {
    headers: { Cookie: `book_reader=${readerToken}` },
  });
  assert((await paidPage.text()).includes(text), "buyer can read paid chapter");
  assert(
    paidPage.headers.get("cache-control")?.includes("no-store"),
    "paid page is not cacheable",
  );
  const paymentIntent = `pi_${slug}`;
  const refund = (amount: number) =>
    processBookWebhook({
      type: "charge.refunded",
      data: {
        object: {
          payment_intent: paymentIntent,
          currency: "usd",
          amount: 500,
          amount_refunded: amount,
          metadata: { purpose: "book", orderId: orders[0].id },
        },
      },
    } as Stripe.Event);
  // The refund can arrive before the completion webhook records its intent ID.
  await refund(500);
  await refund(100);
  const refundedPage = await fetch(origin + chapterPath, {
    headers: { Cookie: `book_reader=${readerToken}` },
  });
  assert(!(await refundedPage.text()).includes(text), "refunded buyer denied");
  const freeSaved = await action({
    action: "saveDraft",
    chapterId,
    revision: published.data.revision,
    draft: { ...draft, free: true },
  });
  assert(freeSaved.response.ok, "mark free");
  const freePublished = await action({
    action: "publish",
    chapterId,
    revision: freeSaved.data.revision,
  });
  assert(freePublished.response.ok, "publish free");
  const freePage = await fetch(origin + chapterPath);
  assert((await freePage.text()).includes(text), "free chapter visible");
  console.log(
    "Book smoke passed: author login, private drafts, edit conflicts, publishing, paywall, buyer access, and out-of-order refunds.",
  );
} finally {
  if (readerId) {
    await db`DELETE FROM book_orders WHERE reader_id=${readerId}`;
    await db`DELETE FROM book_reader_sessions WHERE reader_id=${readerId}`;
    await db`DELETE FROM book_readers WHERE id=${readerId}`;
  }
  if (topicId) await db`DELETE FROM topics WHERE id=${topicId}`;
  await db.close();
  await sql.close?.();
}
