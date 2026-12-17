// Synthetic input for local development and tests. Always return an independent copy.
const variants = [
  ["blanket", "Blanket", "standard", "piece", 2],
  ["shawl", "Shawl", "standard", "piece", 1],
  ["sweater-child-m", "Sweater", "child-M", "piece", 0],
  ["sweater-adult-m", "Sweater", "adult-M", "piece", 1],
  ["jacket-adult-m", "Jacket", "adult-M", "piece", 0],
  ["socks", "Socks", "standard", "pair", 1],
  ["gloves", "Gloves", "standard", "pair", 0],
];

export function createDemoDrive() {
  const catalog = variants.map(([id, name, size, unit]) => ({ id, name, size, unit }));
  const stock = Object.fromEntries(variants.map(([id, , , , received]) => [
    id, { received, available: received, delivered: 0 },
  ]));
  return {
    id: "winter-demo",
    version: 0,
    dropOff: { label: "Demo NGO desk", address: "Fictional campus hall" },
    meetingPoints: [{ id: "east", label: "East gate" }, { id: "west", label: "West gate" }],
    catalog,
    stock,
    tickets: [
      {
        id: "RQ-001", sequence: 1, mediatorId: "mediator-east", pointId: "east", status: "Waiting",
        lines: [{ variantId: "blanket", qty: 1 }, { variantId: "socks", qty: 1 }, { variantId: "sweater-child-m", qty: 1 }],
      },
      {
        id: "RQ-002", sequence: 2, mediatorId: "mediator-west", pointId: "west", status: "Waiting",
        lines: [{ variantId: "shawl", qty: 1 }, { variantId: "sweater-child-m", qty: 1 }],
      },
    ],
  };
}
