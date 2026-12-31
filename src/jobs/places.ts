/** Which country a posting's location names. An unknown place stays unknown. */

const CITIES: Record<string, string> = {
  IN: "bengaluru,bangalore,hyderabad,mumbai,navi mumbai,pune,gurgaon,gurugram,noida,new delhi,delhi,ncr,chennai,kolkata,ahmedabad,jaipur,kochi,chandigarh,mohali,indore,coimbatore,trivandrum,thiruvananthapuram,karnataka,telangana,maharashtra,haryana,tamil nadu,himachal,kerala,gujarat,nagpur,vadodara,mysore,mysuru,bhubaneswar,goa,lucknow",
  US: "san francisco,new york,nyc,seattle,boston,austin,chicago,los angeles,san jose,san diego,san mateo,palo alto,mountain view,menlo park,sunnyvale,santa clara,redwood city,oakland,denver,atlanta,dallas,houston,miami,washington dc,washington,philadelphia,phoenix,portland,salt lake city,raleigh,pittsburgh,detroit,minneapolis,nashville,bay area,california,texas,massachusetts,colorado,florida,illinois,virginia,utah,new jersey,north carolina,pennsylvania,arizona,oregon,michigan,ohio",
  GB: "london,manchester,edinburgh,bristol,birmingham,leeds,glasgow,belfast,england,scotland",
  CA: "toronto,vancouver,montreal,ottawa,calgary,waterloo,ontario,british columbia,quebec,alberta",
  DE: "berlin,munich,hamburg,frankfurt,cologne,stuttgart,düsseldorf,dusseldorf",
  FR: "paris,lyon,toulouse,nantes",
  IE: "dublin,cork,galway",
  NL: "amsterdam,rotterdam,utrecht,eindhoven",
  ES: "madrid,barcelona,valencia,malaga",
  PT: "lisbon,porto",
  IT: "milan,rome,turin",
  CH: "zurich,zürich,geneva,lausanne",
  SE: "stockholm,gothenburg",
  DK: "copenhagen",
  NO: "oslo",
  FI: "helsinki",
  PL: "warsaw,krakow,kraków,wroclaw,gdansk",
  RO: "bucharest,cluj-napoca,cluj,iasi",
  CZ: "prague,brno",
  AT: "vienna",
  HU: "budapest",
  BE: "brussels",
  RS: "belgrade",
  BG: "sofia",
  LT: "vilnius",
  EE: "tallinn",
  UA: "kyiv,lviv",
  IL: "tel aviv,haifa,jerusalem,herzliya",
  AE: "dubai,abu dhabi",
  SA: "riyadh",
  TR: "istanbul",
  SG: "singapore",
  JP: "tokyo,osaka",
  KR: "seoul",
  CN: "beijing,shanghai,shenzhen,hangzhou",
  TW: "taipei",
  HK: "hong kong",
  AU: "sydney,melbourne,brisbane,perth,canberra",
  NZ: "auckland,wellington",
  PH: "manila,cebu",
  VN: "ho chi minh,hanoi",
  TH: "bangkok",
  MY: "kuala lumpur",
  ID: "jakarta",
  BR: "sao paulo,são paulo,rio de janeiro",
  MX: "mexico city,guadalajara,monterrey",
  AR: "buenos aires",
  CO: "bogota,bogotá,medellin",
  CL: "santiago",
  ZA: "cape town,johannesburg",
  KE: "nairobi",
  NG: "lagos",
  EG: "cairo",
};
const EXTRA_NAMES: Record<string, string> = {
  US: "usa,u.s.,u.s.a.,united states of america",
  GB: "uk,u.k.,great britain",
  AE: "uae",
  KR: "south korea,korea",
  CZ: "czech republic",
  NL: "the netherlands",
  TR: "turkey",
};
const STATES =
  /,\s*(?:AL|AK|AZ|AR|CA|CO|CT|DC|DE|FL|GA|HI|IA|ID|IL|IN|KS|KY|LA|MA|MD|ME|MI|MN|MO|MS|MT|NC|ND|NE|NH|NJ|NM|NV|NY|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VA|VT|WA|WI|WV|WY)\b(?!\s*,\s*India)/;

const names = new Intl.DisplayNames(["en"], { type: "region" });
const words = new Map<string, string>();
for (let a = 65; a <= 90; a += 1)
  for (let b = 65; b <= 90; b += 1) {
    const code = String.fromCharCode(a, b);
    const name = names.of(code);
    // ZZ and unassigned codes come back as themselves or "Unknown Region".
    if (name && name !== code && !/unknown|outlying|pseudo/i.test(name))
      words.set(name.toLowerCase(), code);
  }
words.delete("georgia"); // Also a US state.
words.delete("jersey");
for (const [code, list] of [...Object.entries(CITIES), ...Object.entries(EXTRA_NAMES)])
  for (const name of list.split(",")) words.set(name, code);
const escapeWord = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const PLACE = new RegExp(
  `(?<![\\p{L}\\p{N}])(${[...words.keys()]
    .sort((a, b) => b.length - a.length)
    .map(escapeWord)
    .join("|")})(?![\\p{L}\\p{N}])`,
  "giu",
);

export function countriesIn(text: string): Set<string> {
  const found = new Set<string>();
  for (const [, word] of text.matchAll(PLACE)) found.add(words.get(word!.toLowerCase())!);
  if (STATES.test(text)) found.add("US");
  if (/\bUS\b/.test(text)) found.add("US");
  return found;
}
export const countryCode = (name: string): string | null =>
  words.get(name.trim().toLowerCase()) ?? (/^[A-Z]{2}$/.test(name.trim()) ? name.trim() : null);

const REGIONS: Record<string, RegExp> = {
  world: /\b(anywhere|worldwide|global(?:ly)?|any location)\b/i,
  apac: /\b(apac|asia|asia[- ]pacific)\b/i,
  emea: /\bemea\b/i,
  europe: /\b(europe|european union|eu)\b/i,
  latam: /\b(latam|latin america)\b/i,
  americas: /\b(americas|north america)\b/i,
};
const APAC = new Set("IN SG JP KR CN TW HK AU NZ PH VN TH MY ID BD PK LK NP".split(" "));
export const isRemote = (text: string) =>
  /\b(remote|work from home|wfh|distributed|worldwide|anywhere)\b/i.test(text);

export type PlaceMatch = "yes" | "no" | "unknown";
/** Whether a location covers a country. "no" needs another place by name. */
export function covers(location: string, country: string): PlaceMatch {
  const code = countryCode(country);
  if (!code) return location.toLowerCase().includes(country.toLowerCase()) ? "yes" : "unknown";
  const found = countriesIn(location);
  if (found.has(code)) return "yes";
  if (REGIONS.world!.test(location)) return "yes";
  if (REGIONS.apac!.test(location)) return APAC.has(code) ? "yes" : "no";
  if (found.size > 0) return "no";
  return "unknown";
}

const SAME: string[][] = [
  ["bengaluru", "bangalore"],
  ["gurugram", "gurgaon"],
  ["mumbai", "navi mumbai"],
  ["delhi", "new delhi", "ncr", "noida", "gurugram", "gurgaon"],
  ["new york", "nyc"],
  ["san francisco", "bay area"],
];
/** A search place against a posting's place: city, country or "remote". */
export function matchesPlace(location: string, wanted: string): boolean {
  const place = location.toLowerCase();
  const want = wanted.trim().toLowerCase();
  if (!want || place.includes(want)) return true;
  if (/^remote\b/.test(want)) {
    const rest = want.replace(/^remote\b[\s,/-]*(?:in |from )?/, "");
    return isRemote(location) && (!rest || matchesPlace(location, rest));
  }
  if (SAME.some((group) => group[0] === want && group.some((name) => place.includes(name))))
    return true;
  if (
    SAME.some(
      (group) => group.length === 2 && group.includes(want) && group.some((n) => place.includes(n)),
    )
  )
    return true;
  const isCity = Object.values(CITIES).some((list) => list.split(",").includes(want));
  return !isCity && countryCode(want) !== null && covers(location, want) === "yes";
}
