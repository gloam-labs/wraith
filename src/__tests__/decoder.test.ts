import { xdr } from "@stellar/stellar-sdk";
import { parseEvent, parseEvents } from "../decoder";
import * as fixtures from "./fixtures/events.json";

describe("Soroban XDR Decoder", () => {
  const common = {
    ledger: 100,
    ledgerClosedAt: "2024-01-01T00:00:00Z",
    contractId: fixtures.contractId,
    txHash: "abc123txhash",
    id: "0000000000000000001-00001",
    type: "contract",
  };

  it("correctly parses a 'transfer' event", () => {
    const raw = {
      ...common,
      topic: fixtures.transfer.topic.map((t) => xdr.ScVal.fromXDR(t, "base64")),
      value: xdr.ScVal.fromXDR(fixtures.transfer.value, "base64"),
    };

    const result = parseEvent(raw);
    expect(result).not.toBeNull();
    expect(result?.eventType).toBe("transfer");
    expect(result?.fromAddress).toBe(fixtures.alice);
    expect(result?.toAddress).toBe(fixtures.bob);
    expect(result?.amount).toBe("1000000000");
  });

  it("correctly parses a 'mint' event", () => {
    const raw = {
      ...common,
      topic: fixtures.mint.topic.map((t) => xdr.ScVal.fromXDR(t, "base64")),
      value: xdr.ScVal.fromXDR(fixtures.mint.value, "base64"),
    };

    const result = parseEvent(raw);
    expect(result).not.toBeNull();
    expect(result?.eventType).toBe("mint");
    expect(result?.fromAddress).toBeNull(); // mint has no from for our purposes
    expect(result?.toAddress).toBe(fixtures.bob);
    expect(result?.amount).toBe("5000000000");
  });

  it("correctly parses a 'burn' event", () => {
    const raw = {
      ...common,
      topic: fixtures.burn.topic.map((t) => xdr.ScVal.fromXDR(t, "base64")),
      value: xdr.ScVal.fromXDR(fixtures.burn.value, "base64"),
    };

    const result = parseEvent(raw);
    expect(result).not.toBeNull();
    expect(result?.eventType).toBe("burn");
    expect(result?.fromAddress).toBe(fixtures.alice);
    expect(result?.toAddress).toBeNull();
    expect(result?.amount).toBe("100");
  });

  it("correctly parses a 'clawback' event", () => {
    const raw = {
      ...common,
      topic: fixtures.clawback.topic.map((t) => xdr.ScVal.fromXDR(t, "base64")),
      value: xdr.ScVal.fromXDR(fixtures.clawback.value, "base64"),
    };

    const result = parseEvent(raw);
    expect(result).not.toBeNull();
    expect(result?.eventType).toBe("clawback");
    expect(result?.fromAddress).toBe(fixtures.alice);
    expect(result?.toAddress).toBeNull();
    expect(result?.amount).toBe("200");
  });

  it("correctly parses a Protocol 23 SAC 'mint' event (topics: ['mint', to, asset])", () => {
    const raw = {
      ...common,
      topic: fixtures.mintNewSac.topic.map((t) => xdr.ScVal.fromXDR(t, "base64")),
      value: xdr.ScVal.fromXDR(fixtures.mintNewSac.value, "base64"),
    };

    const result = parseEvent(raw);
    expect(result).not.toBeNull();
    expect(result?.eventType).toBe("mint");
    expect(result?.fromAddress).toBeNull();
    expect(result?.toAddress).toBe(fixtures.bob);
    expect(result?.amount).toBe("5000000000");
  });

  it("correctly parses a Protocol 23 ordinary token 'mint' event (topics: ['mint', to])", () => {
    const raw = {
      ...common,
      topic: fixtures.mintNewToken.topic.map((t) => xdr.ScVal.fromXDR(t, "base64")),
      value: xdr.ScVal.fromXDR(fixtures.mintNewToken.value, "base64"),
    };

    const result = parseEvent(raw);
    expect(result).not.toBeNull();
    expect(result?.eventType).toBe("mint");
    expect(result?.fromAddress).toBeNull();
    expect(result?.toAddress).toBe(fixtures.bob);
    expect(result?.amount).toBe("5000000000");
  });

  it("correctly parses an old 'clawback' event with admin and records the holder, not the admin", () => {
    const raw = {
      ...common,
      topic: fixtures.clawbackOld.topic.map((t) => xdr.ScVal.fromXDR(t, "base64")),
      value: xdr.ScVal.fromXDR(fixtures.clawbackOld.value, "base64"),
    };

    const result = parseEvent(raw);
    expect(result).not.toBeNull();
    expect(result?.eventType).toBe("clawback");
    expect(result?.fromAddress).toBe(fixtures.bob); // bob is the holder (topic[2]), alice was admin (topic[1])
    expect(result?.toAddress).toBeNull();
    expect(result?.amount).toBe("200");
  });

  it("correctly parses a Protocol 23 SAC 'clawback' event (topics: ['clawback', from, asset])", () => {
    const raw = {
      ...common,
      topic: fixtures.clawbackNewSac.topic.map((t) => xdr.ScVal.fromXDR(t, "base64")),
      value: xdr.ScVal.fromXDR(fixtures.clawbackNewSac.value, "base64"),
    };

    const result = parseEvent(raw);
    expect(result).not.toBeNull();
    expect(result?.eventType).toBe("clawback");
    expect(result?.fromAddress).toBe(fixtures.alice);
    expect(result?.toAddress).toBeNull();
    expect(result?.amount).toBe("200");
  });

  it("correctly unwraps amount from a muxed destination map ({ amount, to_muxed_id })", () => {
    const raw = {
      ...common,
      topic: fixtures.transferMuxed.topic.map((t) => xdr.ScVal.fromXDR(t, "base64")),
      value: xdr.ScVal.fromXDR(fixtures.transferMuxed.value, "base64"),
    };

    const result = parseEvent(raw);
    expect(result).not.toBeNull();
    expect(result?.eventType).toBe("transfer");
    expect(result?.fromAddress).toBe(fixtures.alice);
    expect(result?.toAddress).toBe(fixtures.bob);
    expect(result?.amount).toBe("1000000000");
    expect(result?.amount).not.toBe("[object Object]");
  });

  it("throws on malformed amount: void value", () => {
    const raw = {
      ...common,
      topic: fixtures.transfer.topic.map((t) => xdr.ScVal.fromXDR(t, "base64")),
      value: xdr.ScVal.fromXDR(fixtures.malformedAmountVoid, "base64"),
    };

    expect(() => parseEvent(raw)).toThrow(/Malformed transfer event: invalid amount/);
  });

  it("throws on malformed amount: string value", () => {
    const raw = {
      ...common,
      topic: fixtures.transfer.topic.map((t) => xdr.ScVal.fromXDR(t, "base64")),
      value: xdr.ScVal.fromXDR(fixtures.malformedAmountString, "base64"),
    };

    expect(() => parseEvent(raw)).toThrow(/Malformed transfer event: invalid amount/);
  });

  it("throws on malformed amount: map without amount key", () => {
    const raw = {
      ...common,
      topic: fixtures.transfer.topic.map((t) => xdr.ScVal.fromXDR(t, "base64")),
      value: xdr.ScVal.fromXDR(fixtures.malformedAmountMap, "base64"),
    };

    expect(() => parseEvent(raw)).toThrow(/Malformed transfer event: invalid amount/);
  });

  it("throws on malformed XDR topics", () => {
    const raw = {
      ...common,
      topic: fixtures.transfer.topic.slice(0, 1).map((t) => xdr.ScVal.fromXDR(t, "base64")), // Missing topics
      value: xdr.ScVal.fromXDR(fixtures.transfer.value, "base64"),
    };

    expect(() => parseEvent(raw)).toThrow(/Malformed transfer event/);
  });

  it("throws on invalid ScVal type in topics", () => {
    const raw = {
      ...common,
      topic: [
        xdr.ScVal.fromXDR(fixtures.transfer.topic[0], "base64"),
        xdr.ScVal.scvVoid(), // Invalid address type
        xdr.ScVal.scvVoid(),
      ],
      value: xdr.ScVal.fromXDR(fixtures.transfer.value, "base64"),
    };

    expect(() => parseEvent(raw)).toThrow();
  });

  it("returns null for non-token events", () => {
    const raw = {
      ...common,
      topic: [xdr.ScVal.scvSymbol("something_else")],
      value: xdr.ScVal.scvVoid(),
    };

    const result = parseEvent(raw);
    expect(result).toBeNull();
  });
});

describe("parseEvents", () => {
  const common = {
    ledger: 100,
    ledgerClosedAt: "2024-01-01T00:00:00Z",
    contractId: fixtures.contractId,
    txHash: "abc123txhash",
    type: "contract",
  };
  const good = (id: string) => ({
    ...common,
    id,
    topic: fixtures.transfer.topic.map((t) => xdr.ScVal.fromXDR(t, "base64")),
    value: xdr.ScVal.fromXDR(fixtures.transfer.value, "base64"),
  });
  // A "transfer" with only the symbol topic: parseEvent throws on this.
  const malformed = {
    ...common,
    id: "0000000000000000001-00002",
    topic: [xdr.ScVal.fromXDR(fixtures.transfer.topic[0], "base64")],
    value: xdr.ScVal.fromXDR(fixtures.transfer.value, "base64"),
  };

  it("skips a malformed event instead of failing the batch", () => {
    expect(() => parseEvent(malformed)).toThrow();
    const records = parseEvents([good("0000000000000000001-00001"), malformed, good("0000000000000000001-00003")], "testnet");
    expect(records).toHaveLength(2);
  });

  it("successfully parses Protocol 23 mint, clawback, and muxed events in batch without failures", () => {
    const p23Batch = [
      {
        ...common,
        id: "p23-01",
        topic: fixtures.mintNewSac.topic.map((t) => xdr.ScVal.fromXDR(t, "base64")),
        value: xdr.ScVal.fromXDR(fixtures.mintNewSac.value, "base64"),
      },
      {
        ...common,
        id: "p23-02",
        topic: fixtures.mintNewToken.topic.map((t) => xdr.ScVal.fromXDR(t, "base64")),
        value: xdr.ScVal.fromXDR(fixtures.mintNewToken.value, "base64"),
      },
      {
        ...common,
        id: "p23-03",
        topic: fixtures.clawbackNewSac.topic.map((t) => xdr.ScVal.fromXDR(t, "base64")),
        value: xdr.ScVal.fromXDR(fixtures.clawbackNewSac.value, "base64"),
      },
      {
        ...common,
        id: "p23-04",
        topic: fixtures.transferMuxed.topic.map((t) => xdr.ScVal.fromXDR(t, "base64")),
        value: xdr.ScVal.fromXDR(fixtures.transferMuxed.value, "base64"),
      },
    ];

    const records = parseEvents(p23Batch, "testnet");
    expect(records).toHaveLength(4);
    expect(records[0].toAddress).toBe(fixtures.bob);
    expect(records[1].toAddress).toBe(fixtures.bob);
    expect(records[2].fromAddress).toBe(fixtures.alice);
    expect(records[3].amount).toBe("1000000000");
  });
});
