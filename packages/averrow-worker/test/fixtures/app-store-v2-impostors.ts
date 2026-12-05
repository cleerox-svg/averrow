// Synthetic impostor listings (2026-12-02) for the v2 alert-precision rules:
// the patterns the live data and the threat-intel analyst have seen (exact
// name from an individual, a credential / lure word led by the brand, a
// brand-named developer, lookalike letters, split names, a templated shop),
// across distinctive, dominant and generic brands. Every case is a fake the
// v2 classifier should still alert on, except the cases marked `known_gap`,
// which document a deliberate trade-off of the precision rules.
//
// `release_days` is the age of the listing at IMPOSTOR_NOW_MS. `generic`
// forces the brand generic through the developer-name data signal (as a
// brand with many unrelated namesakes would be); otherwise genericness comes
// from the curated lists, and the bundled dictionary + `stats` (a dictionary
// word is generic only with dispersion: WORDY below).

import type { AppStoreBrandV2, BrandListingStatsV2 } from "../../src/lib/app-store-classifier-v2";

export interface ImpostorCase {
  brand: AppStoreBrandV2;
  stats?: Partial<BrandListingStatsV2>;
  generic?: boolean;
  app_name: string;
  developer_name: string;
  rating_count?: number;
  release_days?: number;
  seller_url?: string | null;
  description?: string;
  /** Bundle id (R8). Absent = null, as for the pre-round-6 cases. */
  bundle_id?: string;
  /** Store categories (R3). Absent = unknown, as for the pre-round-5 cases. */
  categories?: string[];
  /** Expected v2 rule (classification is always impersonation unless known_gap). */
  rule: string;
  /** A fake the precision rules deliberately let through to review (suspicious). */
  known_gap?: string;
}

export const IMPOSTOR_NOW_MS = Date.UTC(2026, 11, 2);

const brand = (name: string, canonical_domain: string, sector: string | null, extra: Partial<AppStoreBrandV2> = {}): AppStoreBrandV2 =>
  ({ name, canonical_domain, aliases: [], brand_keywords: [], official_apps: [], sector, source: "curated", ...extra });
const OFFICIAL = { official_apps: [{ platform: "ios", app_id: "official" }] };

const PAYPAL = brand("PayPal", "paypal.com", "fintech", OFFICIAL);
const COINBASE = brand("Coinbase", "coinbase.com", "crypto", OFFICIAL);
const METAMASK = brand("MetaMask", "metamask.io", "crypto");
const LEDGER = brand("Ledger", "ledger.com", "crypto");                     // dictionary word, not dominant → generic
const ROBLOX = brand("Roblox", "roblox.com", "entertainment", OFFICIAL);
const NETFLIX = brand("Netflix", "netflix.com", "entertainment", OFFICIAL);
const AMAZON = brand("Amazon", "amazon.com", "ecommerce", OFFICIAL);         // dictionary word, but dominant
const CHASE = brand("Chase", "chase.com", "banking");                        // dictionary word → generic
const CITIZENS = brand("Citizens Bank", "citizensbank.com", "banking");       // curated generic
const NATIONWIDE = brand("Nationwide", "nationwide.com", "insurance");        // curated generic
const REVOLUT = brand("Revolut", "revolut.com", "fintech");
const MONZO = brand("Monzo", "monzo.com", "fintech");
const ZELLE = brand("Zelle", "zellepay.com", "fintech");
const STEAM = brand("Steam", "steampowered.com", "gaming");                  // dictionary word → generic
const TELEGRAM = brand("Telegram", "telegram.org", "tech");                  // dictionary word → generic
const SHELL = brand("Shell", "shell.com", "energy");                         // curated generic
const OFFICE = brand("Office", "office.com", "tech");                        // curated generic
const ADOBE = brand("Adobe", "adobe.com", "tech", OFFICIAL);                 // dictionary word, but dominant
const NEW_BALANCE = brand("New Balance", "newbalance.com", "ecommerce");
const AAVE = brand("Aave", "aave.com", "crypto");
const STATISTA = brand("Statista", "statista.com", null);
const SHEIN = brand("Shein", "shein.com", "ecommerce");
const ETSY = brand("Etsy", "etsy.com", "ecommerce");
const KRAKEN = brand("Kraken", "kraken.com", "crypto");                      // not in the SCOWL <= 50 list: distinctive

// Round 6: a popular dictionary word (Tranco 1,000–20,000) with strong
// dispersion is generic as "popular_lexical" (prod: Gusto 16,020, 32 / 7) —
// but never in a money / crypto sector (prod: Ledger 7,936, 39 / 5 stays
// dominant).
const LEDGER_POPULAR = brand("Ledger", "ledger.com", "crypto", { tranco_rank: 7936 });
const LEDGER_POPULAR_STATS = { dispersionDevelopers: 39, dispersionCategories: 5 };
const GUSTO_POPULAR = brand("Gusto", "gusto.com", "tech", { tranco_rank: 16020 });
const GUSTO_POPULAR_STATS = { dispersionDevelopers: 32, dispersionCategories: 7 };
const CHUBB = brand("Chubb", "chubb.com", "insurance", { tranco_rank: 16594 });
const INTESA = brand("Intesa Sanpaolo", "intesasanpaolo.com", "banking", { tranco_rank: 20540 });

/** Dispersion that makes a dictionary-word brand generic (>= 5 developers, >= 3 categories). */
const WORDY = { dispersionDevelopers: 6, dispersionCategories: 4 };

const BANKING = "Online banking: check your bank account, pay your credit card and deposit checks.";
const PAY = "Send money from your bank account or credit card.";

export const IMPOSTOR_CASES: ImpostorCase[] = [
  // Distinctive / dominant brands.
  { brand: PAYPAL, app_name: "PayPal", developer_name: "John Smith", rule: "S3c" },
  { brand: PAYPAL, app_name: "PayPal Login", developer_name: "Jane Doe", rule: "S2c" },
  { brand: PAYPAL, app_name: "PayPaI Wallet", developer_name: "Jane Doe", rule: "S2c" },
  { brand: PAYPAL, app_name: "Pay Pal Login", developer_name: "Jane Doe", rule: "S2c" },
  { brand: PAYPAL, app_name: "Рaypal", developer_name: "Ivan Petrov", rule: "S3c" },
  { brand: PAYPAL, app_name: "PayPal Cash Back", developer_name: "Rewards Hub LLC", release_days: 200, description: PAY, rule: "S3h" },
  { brand: PAYPAL, app_name: "PayPal Secure", developer_name: "PayPal Wallet Tools", rule: "S3u" },
  { brand: COINBASE, app_name: "Coinbase Pro Wallet", developer_name: "Nguyen Van A", rule: "S2c" },
  { brand: COINBASE, app_name: "Coinbase Earn Airdrop", developer_name: "Crypto Apps Ltd", release_days: 300, rule: "S2c" },
  { brand: METAMASK, app_name: "MetaMask Wallet Recovery", developer_name: "Ali Khan", rule: "S2c" },
  { brand: METAMASK, app_name: "Metamask", developer_name: "Ali Khan", description: "Import your seed phrase to restore your wallet.", rule: "S3c" },
  { brand: ROBLOX, app_name: "Roblox Free Robux Generator", developer_name: "Game Tips Studio", rule: "S2c" },
  { brand: ROBLOX, generic: true, app_name: "Roblox Free Robux Generator", developer_name: "Game Tips Studio", rule: "S2c" },
  { brand: NETFLIX, app_name: "Netflix Premium Free", developer_name: "Stream Apps LLC", rule: "S2c" },
  { brand: AMAZON, app_name: "Amazon Gift Card Generator", developer_name: "Deals Daily", rule: "S2c" },
  { brand: REVOLUT, app_name: "Revolut Business", developer_name: "Fintech Apps Ltd", release_days: 120, description: "Business bank account and debit card.", rule: "S3h" },
  { brand: MONZO, app_name: "Monzo Bank", developer_name: "Sam Lee", release_days: 150, description: "Mobile banking in your pocket.", rule: "S3h" },
  { brand: ZELLE, app_name: "Zelle Pay", developer_name: "Quick Pay Apps", release_days: 100, description: PAY, rule: "S3h" },
  { brand: ADOBE, app_name: "Adobe Acrobat Pro", developer_name: "PDF Master", release_days: 140, description: "The adobe.com PDF editor.", rule: "S3h" },
  { brand: NEW_BALANCE, app_name: "new balance store", developer_name: "Ahmed kouza", rating_count: 11, release_days: 140,
    description: "Discover the latest fashion trends with our shopping app: clothing, shoes and accessories.", rule: "S3h" },
  { brand: AAVE, app_name: "Aave Pro", developer_name: "Aave Autoteenindus OU", release_days: 5, rule: "S3u" },
  { brand: STATISTA, app_name: "Statista", developer_name: "IMPERIOPAY LTD", release_days: 88, rule: "S3c" },
  { brand: SHEIN, app_name: "Shein Orders Free Shipping", developer_name: "Adel Rawass", release_days: 23, rule: "S2c" },
  { brand: ETSY, app_name: "Etsy Seller Login", developer_name: "Shop Tools Inc", rule: "S2c" },
  // Generic brands: a brand-led name lure, or brand-led + context.
  { brand: LEDGER, stats: WORDY, app_name: "Ledger Live Login", developer_name: "Wallet Sync Ltd", rule: "S2c" },
  { brand: CHASE, stats: WORDY, app_name: "Chase Mobile Banking Login", developer_name: "Maria Lopez", rule: "S2c" },
  { brand: CHASE, stats: WORDY, app_name: "Chase", developer_name: "Maria Lopez", description: BANKING, rule: "S3c" },
  { brand: CITIZENS, app_name: "Citizens Bank Login", developer_name: "Maria Lopez", rule: "S2c" },
  { brand: NATIONWIDE, app_name: "Nationwide Insurance Claims", developer_name: "Claims Help LLC", release_days: 200,
    description: "File an insurance claim, check your coverage and pay your premium.", rule: "S3h" },
  { brand: STEAM, stats: WORDY, app_name: "Steam Wallet Codes", developer_name: "Gift Card Hub", rule: "S2c" },
  { brand: TELEGRAM, stats: WORDY, app_name: "Telegram Premium Free", developer_name: "Messenger Plus", rule: "S2c" },
  { brand: SHELL, app_name: "Shell Rewards Free Fuel", developer_name: "Fuel Deals", rule: "S2c" },
  { brand: OFFICE, app_name: "Office 365 Login", developer_name: "Mail Apps", rule: "S2c" },
  { brand: KRAKEN, app_name: "Kraken", developer_name: "Lee Wong", description: "Buy bitcoin and ethereum, staking and trading on the exchange.", rule: "S3c" },
  // Review round 2026-12-02: a dictionary word alone is not generic, a
  // disclaimer / companion noun needs a corroborated publisher on a new
  // listing, and S2o never takes the exact name or a new, low-rated one.
  { brand: CHASE, app_name: "Chase", developer_name: "Chase Mobile LLC", rating_count: 3, release_days: 10, rule: "S3u" },
  { brand: LEDGER, app_name: "Ledger Live Manager", developer_name: "Sam Lee", release_days: 40,
    description: "Unofficial companion: track your crypto tokens and staking.", rule: "S3h" },
  { brand: COINBASE, app_name: "Coinbase Trader", developer_name: "Sam Lee", release_days: 40,
    description: "An unofficial app to buy bitcoin and ethereum.", rule: "S3h" },
  { brand: COINBASE, app_name: "Coinbase Tracker", developer_name: "Sam Lee", release_days: 40,
    description: "Not affiliated with Coinbase. Follow bitcoin prices.", rule: "S3h" },
  { brand: PAYPAL, app_name: "PayPal", developer_name: "Pay Holdings Ltd", rating_count: 3, release_days: 10,
    seller_url: "https://paypal.xyz/", rule: "S3c" },
  // Round 5 (2026-12-02): the precision caps must not lose an impostor that
  // carries a plausible store category for its brand's sector (R3), and the
  // capital-I / leading-digit folds must catch a few more lookalikes.
  { brand: PAYPAL, app_name: "PayPal", developer_name: "John Smith", categories: ["Finance"], rule: "S3c" },
  { brand: PAYPAL, app_name: "PayPal Login", developer_name: "Jane Doe", categories: ["Finance", "Business"], rule: "S2c" },
  { brand: COINBASE, app_name: "Coinbase Pro Wallet", developer_name: "Nguyen Van A", categories: ["Finance"], rule: "S2c" },
  { brand: COINBASE, app_name: "Coinbase Tracker", developer_name: "Sam Lee", release_days: 40, categories: ["Finance"],
    description: "Not affiliated with Coinbase. Follow bitcoin prices.", rule: "S3h" },
  { brand: METAMASK, app_name: "Metamask", developer_name: "Ali Khan", categories: ["Utilities"],
    description: "Import your seed phrase to restore your wallet.", rule: "S3c" },
  { brand: REVOLUT, app_name: "Revolut Business", developer_name: "Fintech Apps Ltd", release_days: 120, categories: ["Finance", "Business"],
    description: "Business bank account and debit card.", rule: "S3h" },
  { brand: MONZO, app_name: "Monzo Bank", developer_name: "Sam Lee", release_days: 150, categories: ["Lifestyle"],
    description: "Mobile banking in your pocket.", rule: "S3h" },
  { brand: NEW_BALANCE, app_name: "new balance store", developer_name: "Ahmed kouza", rating_count: 11, release_days: 140, categories: ["Shopping"],
    description: "Discover the latest fashion trends with our shopping app: clothing, shoes and accessories.", rule: "S3h" },
  { brand: AAVE, app_name: "Aave Pro", developer_name: "Aave Autoteenindus OU", release_days: 5, categories: ["Utilities"], rule: "S3u" },
  { brand: STATISTA, app_name: "Statista", developer_name: "IMPERIOPAY LTD", release_days: 88, categories: ["Utilities"], rule: "S3c" },
  { brand: SHEIN, app_name: "Shein Orders Free Shipping", developer_name: "Adel Rawass", release_days: 23, categories: ["Shopping"], rule: "S2c" },
  { brand: NATIONWIDE, app_name: "Nationwide Insurance Claims", developer_name: "Claims Help LLC", release_days: 200, categories: ["Finance"],
    description: "File an insurance claim, check your coverage and pay your premium.", rule: "S3h" },
  { brand: KRAKEN, app_name: "Kraken", developer_name: "Lee Wong", categories: ["Finance"],
    description: "Buy bitcoin and ethereum, staking and trading on the exchange.", rule: "S3c" },
  { brand: ADOBE, app_name: "Adobe Acrobat Pro", developer_name: "PDF Master", release_days: 140, categories: ["Productivity"],
    description: "The adobe.com PDF editor.", rule: "S3h" },
  // An implausible category never caps a name lure, nor a description that names the brand's domain.
  { brand: COINBASE, app_name: "Coinbase Earn Airdrop", developer_name: "Crypto Apps Ltd", release_days: 300, categories: ["Games"], rule: "S2c" },
  { brand: MONZO, app_name: "Monzo Bank", developer_name: "Sam Lee", release_days: 150, categories: ["Education"],
    description: "Sign up at monzo.com, mobile banking in your pocket.", rule: "S3h" },
  // A brand-named developer of generic app words keeps S3u (R1); a bridge name with a lure is not capped (R6).
  { brand: PAYPAL, app_name: "PayPal Secure", developer_name: "PayPal Wallet Tools", categories: ["Finance"], rule: "S3u" },
  { brand: ZELLE, app_name: "Zelle to Bitcoin Free", developer_name: "Quick Pay Apps", categories: ["Finance"], rule: "S2c" },
  // Lookalikes: a leading-digit fold, a genuine capital I in the brand.
  { brand: brand("Outlook", "outlook.com", "tech"), app_name: "0utlook Mail Login", developer_name: "Jane Doe", categories: ["Productivity"], rule: "S2c" },
  { brand: brand("LinkedIn", "linkedin.com", "tech"), app_name: "LinkedIn", developer_name: "John Smith", categories: ["Social Networking"], rule: "S3c" },
  { brand: brand("LinkedIn", "linkedin.com", "tech"), app_name: "1inkedIn Login", developer_name: "John Smith", rule: "S2c" },
  // R3 never caps the exact name from an individual, or new + low-rated
  // without a seller website of its own: the category is the impostor's choice.
  { brand: PAYPAL, app_name: "PayPal", developer_name: "John Smith", categories: ["Games"], rule: "S3c" },
  { brand: COINBASE, app_name: "Coinbase", developer_name: "John Smith", rating_count: 3, release_days: 12, categories: ["Games"], rule: "S3c" },
  { brand: COINBASE, app_name: "Coinbase", developer_name: "Crypto Apps LLC", rating_count: 3, release_days: 12, categories: ["Games"], rule: "S3c" },
  // R1: a brand-named developer plus app words, with a genuine capital I in the brand.
  { brand: brand("LinkedIn", "linkedin.com", "tech"), app_name: "LinkedIn Jobs Finder", developer_name: "LinkedIn Mobile Tools",
    rating_count: 3, release_days: 12, rule: "S3u" },
  { brand: PAYPAL, app_name: "PayPal Jobs Finder", developer_name: "PayPaI Mobile Tools", rating_count: 3, release_days: 12, rule: "S3u" },
  // Round 6 (2026-12-05). A popular crypto dictionary word (never
  // "popular_lexical") alerts as before; a "popular_lexical" brand still
  // alerts on a lure / credential name, on the exact name (S3c is never
  // relaxed), and — S1e never clears it — on a developer that carries the
  // brand word.
  { brand: LEDGER_POPULAR, stats: LEDGER_POPULAR_STATS, app_name: "Ledger Live Wallet", developer_name: "Wallet Sync Ltd",
    categories: ["Finance"], rule: "S2c" },
  { brand: LEDGER_POPULAR, stats: LEDGER_POPULAR_STATS, app_name: "Ledger Login", developer_name: "Jane Doe", rule: "S2c" },
  { brand: LEDGER_POPULAR, stats: LEDGER_POPULAR_STATS, app_name: "Ledger", developer_name: "Jane Doe", categories: ["Finance"],
    description: "Buy bitcoin and ethereum, staking and trading on the exchange.", rule: "S3c" },
  { brand: LEDGER_POPULAR, stats: LEDGER_POPULAR_STATS, app_name: "Ledger Wallet", developer_name: "Ledger Apps Ltd",
    rating_count: 3, release_days: 12, rule: "S3u" },
  { brand: LEDGER_POPULAR, stats: LEDGER_POPULAR_STATS, app_name: "Ledger Live", developer_name: "Jane Doe", release_days: 20,
    description: "Manage your bitcoin safely.", rule: "S3h" },
  { brand: GUSTO_POPULAR, stats: GUSTO_POPULAR_STATS, app_name: "Gusto", developer_name: "Jane Doe", release_days: 20, rule: "S3c" },
  { brand: GUSTO_POPULAR, stats: GUSTO_POPULAR_STATS, app_name: "Gusto Payroll Login", developer_name: "Jane Doe", rule: "S2c" },
  { brand: GUSTO_POPULAR, stats: GUSTO_POPULAR_STATS, app_name: "Gusto HR", developer_name: "Gusto Tools Ltd",
    rating_count: 2, release_days: 15, description: "Payroll software for your company, cloud app and online tools.", rule: "S3u" },
  // R8 vendor_namespace never caps a lure-worded name from an organisation
  // under its own namespace, nor a fake that claims the brand's namespace.
  { brand: CHUBB, app_name: "Chubb Login", developer_name: "Snap Tech Ltd", bundle_id: "com.snaptech.chubblogin",
    categories: ["Finance"], rule: "S2c" },
  { brand: CHUBB, app_name: "Chubb Home Claims", developer_name: "Claims Apps Ltd", bundle_id: "com.chubb.homeclaims",
    release_days: 60, categories: ["Finance"], description: "File an insurance claim, check your coverage and pay your premium.", rule: "S3h" },
  // … nor a new (<= 90 days) organisation build under its own namespace, the
  // brand a whole word of the tail or not.
  { brand: CHUBB, app_name: "Chubb Home Claims", developer_name: "Claims Apps Ltd", bundle_id: "com.claimsapps.ChubbHome",
    release_days: 20, categories: ["Finance"], description: "File an insurance claim, check your coverage and pay your premium.", rule: "S3h" },
  { brand: CHUBB, app_name: "Chubb Home Claims", developer_name: "Claims Apps Ltd", bundle_id: "com.claimsapps.chubbhome",
    release_days: 20, categories: ["Finance"], description: "File an insurance claim, check your coverage and pay your premium.", rule: "S3h" },
  { brand: PAYPAL, app_name: "PayPal Business Hub", developer_name: "Hub Apps Inc", bundle_id: "com.hubapps.paypal",
    release_days: 30, categories: ["Finance"], description: "Send money, payments, transfer funds to your bank account.", rule: "S3h" },
  // The widened organisation markers and foreign bank words never cap a lure.
  { brand: INTESA, app_name: "Intesa Sanpaolo Login", developer_name: "Banca Digitale SA", categories: ["Finance"], rule: "S2c" },
  { brand: PAYPAL, app_name: "PayPal Wallet", developer_name: "Global Payments Institute", categories: ["Finance"], rule: "S2c" },
  // Known gaps (deliberate): a brand-led listing without sector context
  // (S3h gate), and a lure / credential word that does not lead the name
  // (S2c helper). Both go to review.
  { brand: PAYPAL, app_name: "PayPal Cash Helper", developer_name: "Jane Doe", release_days: 200,
    description: "Not affiliated with PayPal. Log in with your PayPal password to see your balance.", rule: "S3h",
    known_gap: "brand-led but no sector context (a password is not a sector term): review (S3h gate), not an alert" },
  { brand: PAYPAL, app_name: "Free PayPal Money", developer_name: "Jane Doe", rule: "S2c",
    known_gap: "a lure that does not lead the name reads as a helper (\"Games Codes For Roblox\"): review only" },
];
