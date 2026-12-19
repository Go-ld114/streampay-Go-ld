import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { StreamStore } from "../../store.js";
import { chatAlertEventFromEvent, storeChatLookup } from "./events.js";
import type { DecodedEvent } from "../../types.js";

const ALICE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const BOB = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBXAMPLE";

function event(name: string, data: DecodedEvent["data"]): DecodedEvent {
  return {
    id: "0001-0002",
    pagingToken: "p",
    ledger: 5,
    ledgerClosedAt: "2026-04-01T00:00:00.000Z",
    contractId: "C123",
    name,
    streamId: "1",
    data,
  };
}

describe("chat event mapping and stream lookup", () => {
  it("maps stream events to alerts with stable outbox idempotency keys and string amounts", () => {
    const created = chatAlertEventFromEvent(
      event("stream_created", {
        sender: ALICE,
        recipient: BOB,
        token: "USDC",
        deposit: 500000n,
      }),
    );
    assert.deepEqual(created, {
      idempotencyKey: "event:0001-0002",
      type: "stream_created",
      streamId: "1",
      sender: ALICE,
      recipient: BOB,
      token: "USDC",
      amount: "500000",
      occurredAt: "2026-04-01T00:00:00.000Z",
    });

    const withdrawn = chatAlertEventFromEvent(event("withdrawn", { amount: "250000" }), {
      streamId: "1",
      sender: ALICE,
      recipient: BOB,
      token: "USDC",
      deposit: "500000",
      withdrawn: "250000",
      startTime: "1",
      endTime: "2",
      cancelable: true,
      status: "active",
      lastLedger: 5,
      updatedAt: "2026-04-01T00:00:00.000Z",
    });
    assert.equal(withdrawn?.type, "withdrawal");
    assert.equal(withdrawn?.amount, "250000");
    assert.equal(withdrawn?.sender, ALICE);

    assert.equal(chatAlertEventFromEvent(event("stream_cancelled", { sender: ALICE })), null);
    assert.equal(chatAlertEventFromEvent(event("ownership_accepted", { sender: ALICE, recipient: BOB })), null);
  });

  it("reads projected streams for command lookups", async () => {
    const store = new StreamStore(":memory:");
    store.replaceProjection({
      streamId: "9",
      sender: ALICE,
      recipient: BOB,
      token: "USDC",
      deposit: "700",
      withdrawn: "0",
      startTime: "100",
      endTime: "2000",
      cancelable: true,
      status: "active",
      lastLedger: 5,
      updatedAt: "2026-04-01T00:00:00.000Z",
    });
    const lookup = storeChatLookup(store);
    const stream = await lookup.getStream("9");
    assert.equal(stream?.streamId, "9");
    assert.equal(stream?.endedAt, 2000);
    assert.equal(stream?.deposit, "700");

    const listed = await lookup.listStreamsForAddresses([ALICE], 10);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].recipient, BOB);
    assert.deepEqual(await lookup.listStreamsForAddresses([], 10), []);
    assert.equal(await lookup.getStream("missing"), null);
    store.db.close();
  });
});
