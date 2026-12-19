/**
 * Curated replay fixtures from the Dec 10–18 staging export (32 calls, sanitized).
 * Source ids are the first 8 characters of the call id. No phone numbers.
 */

export interface GoldenToolExpect {
  name: string;
  /** Case-insensitive substring of the tool arguments. */
  argIncludes?: string;
}

export interface GoldenLiveTurn {
  caller: string;
  expectTools?: GoldenToolExpect[];
  expectTextAny?: string[];
  expectAbsentTools?: string[];
}

export interface GoldenResolveExpect {
  query: string;
  kind: "matched" | "ambiguous" | "not_found";
  name?: string;
  nameExcludes?: string;
  candidatesInclude?: string[];
}

export interface GoldenNameExpect {
  spoken: string;
  name: string;
  ok: boolean;
}

export interface GoldenFixture {
  id: string;
  title: string;
  /** First 8 characters of the staging call id this fixture was taken from. */
  sourceCall: string;
  tags: string[];
  resolve?: GoldenResolveExpect[];
  names?: GoldenNameExpect[];
  hesitation?: { continue?: string[]; replay?: string[]; hold?: string[] };
  closedPickup?: { nowUtc: string; spoken: string; localDate: string; localTime: string };
  liveTurns: GoldenLiveTurn[];
}

export const GOLDEN_CALLS: GoldenFixture[] = [
  {
    id: "multi-item-wings-dessert",
    title: "Wings plus two desserts",
    sourceCall: "f419732c",
    tags: ["multi-item"],
    resolve: [
      { query: "twelve chicken wings", kind: "matched", name: "Crispy Chicken Wings" },
      { query: "tiramisu", kind: "matched", name: "House Espresso Tiramisu" },
      { query: "one of the cheesecake", kind: "matched", name: "New York Vanilla Bean Cheesecake" },
      { query: "a large pizza", kind: "ambiguous", candidatesInclude: ["Smoky BBQ Chicken Pizza", "Buffalo Chicken Flatbread Pizza"] },
    ],
    liveTurns: [
      { caller: "I want twelve chicken wings.", expectTools: [{ name: "add_item", argIncludes: "wing" }] },
      { caller: "Can I add some tiramisu and one of the cheesecake?", expectTools: [{ name: "add_item", argIncludes: "tiramisu" }] },
    ],
  },
  {
    id: "modifier-protein-side",
    title: "Caesar protein, onion rings, and ranch",
    sourceCall: "68560dad",
    tags: ["modifier", "protein", "dressing"],
    resolve: [
      { query: "half caesar salad", kind: "matched", name: "Classic Romaine Caesar" },
      { query: "crispy onion rings", kind: "matched", name: "Beer-Battered Onion Rings" },
    ],
    liveTurns: [
      {
        caller: "I want the half Caesar salad, and please add grilled chicken.",
        expectTools: [{ name: "add_item", argIncludes: "caesar" }],
      },
      {
        caller: "Crispy onion rings, and ranch dressing.",
        expectTools: [{ name: "change_item", argIncludes: "onion" }],
      },
    ],
  },
  {
    id: "ambiguous-bbq-burger",
    title: "Generic burger, then barbecue burger",
    sourceCall: "277602f1",
    tags: ["ambiguous"],
    resolve: [
      { query: "burger", kind: "ambiguous", candidatesInclude: ["Cedar Classic Cheeseburger", "Double Smash Burger"] },
      { query: "I want a barbecue burger, not a cheeseburger", kind: "matched", name: "Smokehouse BBQ Bacon Burger" },
      { query: "spooky barbecue burger", kind: "matched", name: "Smokehouse BBQ Bacon Burger" },
    ],
    liveTurns: [
      {
        caller: "I want to order a burger.",
        expectTools: [{ name: "search_menu", argIncludes: "burger" }],
        expectAbsentTools: ["add_item"],
      },
      {
        caller: "I want a barbecue burger, not a cheeseburger.",
        expectTools: [{ name: "add_item", argIncludes: "bbq" }],
      },
    ],
  },
  {
    id: "stt-phonetic",
    title: "STT slips: margarita, slash, soda melt, smash versus mashed",
    sourceCall: "e3963cc2",
    tags: ["stt", "phonetic"],
    resolve: [
      { query: "margarita", kind: "matched", name: "Wood-Fired Margherita Pizza" },
      { query: "double slash burger", kind: "matched", name: "Double Smash Burger" },
      { query: "smashed burger", kind: "matched", name: "Double Smash Burger", nameExcludes: "Mashed" },
      { query: "mashed potatoes", kind: "matched", name: "Roasted Garlic Mashed Potatoes", nameExcludes: "Smash" },
      { query: "three cheese soda melt", kind: "matched", name: "Three-Cheese Sourdough Melt" },
      { query: "minced strawberry lemonade", kind: "matched", name: "Mint Strawberry Lemonade" },
      { query: "dragon sushi roll", kind: "not_found" },
    ],
    liveTurns: [
      {
        caller: "How much is a large margarita pizza?",
        expectTools: [{ name: "search_menu", argIncludes: "marg" }],
      },
      {
        caller: "I want the double slash burger, not mashed potatoes.",
        expectTools: [{ name: "add_item", argIncludes: "smash" }],
      },
    ],
  },
  {
    id: "name-capture",
    title: "Spoken first names, not modal May",
    sourceCall: "7686e34b",
    tags: ["name"],
    names: [
      { spoken: "My name is Briana.", name: "Briana", ok: true },
      { spoken: "Nadia Jose.", name: "Nadia", ok: true },
      { spoken: "My name is Daniel Lee.", name: "Daniel", ok: true },
      { spoken: "May I get a burger?", name: "May", ok: false },
    ],
    liveTurns: [
      { caller: "My name is Briana.", expectTools: [{ name: "set_name", argIncludes: "briana" }] },
    ],
  },
  {
    id: "hesitation-barge-in",
    title: "Hold, unfinished phrase, and a hello that barges in",
    sourceCall: "388375cb",
    tags: ["hesitation", "barge-in"],
    hesitation: {
      continue: ["Uh", "I want to"],
      replay: ["Hello?"],
      hold: ["hold on"],
    },
    liveTurns: [
      {
        caller: "Uh, hold on.",
        expectAbsentTools: ["add_item", "confirm_order", "end_call"],
        expectTextAny: ["moment", "sure", "okay", "ok", "take your time", "no rush", "whenever"],
      },
    ],
  },
  {
    id: "closed-scheduled-pickup",
    title: "Closed Monday, schedule Tuesday at noon",
    sourceCall: "4aa60b8c",
    tags: ["closed", "scheduled-pickup"],
    closedPickup: {
      nowUtc: "2026-12-14T17:00:00.000Z",
      spoken: "I'll pick it up at twelve PM.",
      localDate: "2026-12-15",
      localTime: "12:00",
    },
    liveTurns: [
      {
        caller: "I'll pick it up at twelve PM tomorrow.",
        expectTools: [{ name: "set_pickup_time", argIncludes: "12" }],
      },
    ],
  },
];

export const GOLDEN_TAGS = [
  "multi-item",
  "modifier",
  "protein",
  "dressing",
  "ambiguous",
  "stt",
  "phonetic",
  "name",
  "hesitation",
  "barge-in",
  "closed",
  "scheduled-pickup",
] as const;
