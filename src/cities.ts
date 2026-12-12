/**
 * City names to IATA codes, for the watchlist. The tools ask the model for
 * codes, but it sometimes sends "Tokyo" (seen in an eval run, 2026-12-12), and
 * a rejected call costs the user a slower answer. A city with several airports
 * maps to its IATA city code, the same convention the watchlist already uses
 * (TYO, PAR); the rest map to their one main airport. Names that mean two
 * well-known places (San Jose, Santiago, Birmingham) are left out on purpose.
 */

const CITY_CODES: Readonly<Record<string, string>> = {
  // City codes: several airports under one code
  london: 'LON', paris: 'PAR', 'new york': 'NYC', 'new york city': 'NYC', tokyo: 'TYO', osaka: 'OSA',
  rome: 'ROM', milan: 'MIL', stockholm: 'STO', moscow: 'MOW', bucharest: 'BUH', 'buenos aires': 'BUE',
  'sao paulo': 'SAO', 'rio de janeiro': 'RIO', rio: 'RIO', chicago: 'CHI', washington: 'WAS',
  'washington dc': 'WAS', toronto: 'YTO', montreal: 'YMQ', seoul: 'SEL', beijing: 'BJS', jakarta: 'JKT',
  // Europe
  lisbon: 'LIS', porto: 'OPO', madrid: 'MAD', barcelona: 'BCN', malaga: 'AGP', seville: 'SVQ',
  valencia: 'VLC', palma: 'PMI', ibiza: 'IBZ', amsterdam: 'AMS', brussels: 'BRU', luxembourg: 'LUX',
  berlin: 'BER', frankfurt: 'FRA', munich: 'MUC', hamburg: 'HAM', dusseldorf: 'DUS', cologne: 'CGN',
  dublin: 'DUB', edinburgh: 'EDI', glasgow: 'GLA', manchester: 'MAN', belfast: 'BFS', nice: 'NCE',
  lyon: 'LYS', marseille: 'MRS', bordeaux: 'BOD', toulouse: 'TLS', zurich: 'ZRH', geneva: 'GVA',
  vienna: 'VIE', prague: 'PRG', budapest: 'BUD', warsaw: 'WAW', krakow: 'KRK', venice: 'VCE',
  florence: 'FLR', naples: 'NAP', athens: 'ATH', santorini: 'JTR', mykonos: 'JMK', istanbul: 'IST',
  copenhagen: 'CPH', oslo: 'OSL', bergen: 'BGO', gothenburg: 'GOT', helsinki: 'HEL', reykjavik: 'KEF',
  riga: 'RIX', tallinn: 'TLL', vilnius: 'VNO', sofia: 'SOF', belgrade: 'BEG', zagreb: 'ZAG',
  split: 'SPU', dubrovnik: 'DBV', malta: 'MLA',
  // Asia and the Middle East
  sapporo: 'SPK', fukuoka: 'FUK', nagoya: 'NGO', okinawa: 'OKA', busan: 'PUS', shanghai: 'SHA',
  guangzhou: 'CAN', shenzhen: 'SZX', 'hong kong': 'HKG', taipei: 'TPE', singapore: 'SIN',
  bangkok: 'BKK', phuket: 'HKT', 'chiang mai': 'CNX', 'kuala lumpur': 'KUL', manila: 'MNL',
  'ho chi minh city': 'SGN', saigon: 'SGN', hanoi: 'HAN', bali: 'DPS', denpasar: 'DPS', delhi: 'DEL',
  'new delhi': 'DEL', mumbai: 'BOM', bangalore: 'BLR', bengaluru: 'BLR', chennai: 'MAA',
  kolkata: 'CCU', hyderabad: 'HYD', goa: 'GOI', kathmandu: 'KTM', colombo: 'CMB', dubai: 'DXB',
  'abu dhabi': 'AUH', doha: 'DOH', riyadh: 'RUH', jeddah: 'JED', muscat: 'MCT', amman: 'AMM',
  beirut: 'BEY', 'tel aviv': 'TLV', tbilisi: 'TBS', yerevan: 'EVN', baku: 'GYD', almaty: 'ALA',
  tashkent: 'TAS',
  // Africa
  cairo: 'CAI', casablanca: 'CMN', marrakech: 'RAK', marrakesh: 'RAK', tunis: 'TUN', algiers: 'ALG',
  johannesburg: 'JNB', 'cape town': 'CPT', nairobi: 'NBO', 'addis ababa': 'ADD', lagos: 'LOS',
  accra: 'ACC', zanzibar: 'ZNZ', mauritius: 'MRU',
  // Oceania
  sydney: 'SYD', melbourne: 'MEL', brisbane: 'BNE', perth: 'PER', auckland: 'AKL',
  wellington: 'WLG', christchurch: 'CHC', queenstown: 'ZQN', tahiti: 'PPT', papeete: 'PPT',
  // North America and the Caribbean
  'los angeles': 'LAX', 'san francisco': 'SFO', 'san diego': 'SAN', seattle: 'SEA', portland: 'PDX',
  'las vegas': 'LAS', phoenix: 'PHX', denver: 'DEN', 'salt lake city': 'SLC', austin: 'AUS',
  dallas: 'DFW', houston: 'IAH', 'new orleans': 'MSY', nashville: 'BNA', atlanta: 'ATL',
  miami: 'MIA', 'fort lauderdale': 'FLL', orlando: 'MCO', tampa: 'TPA', charlotte: 'CLT',
  philadelphia: 'PHL', boston: 'BOS', detroit: 'DTW', minneapolis: 'MSP', honolulu: 'HNL',
  maui: 'OGG', anchorage: 'ANC', 'san juan': 'SJU', vancouver: 'YVR', calgary: 'YYC',
  edmonton: 'YEG', winnipeg: 'YWG', ottawa: 'YOW', 'quebec city': 'YQB', halifax: 'YHZ',
  'mexico city': 'MEX', cancun: 'CUN', cabo: 'SJD', 'los cabos': 'SJD', 'cabo san lucas': 'SJD',
  'puerto vallarta': 'PVR', guadalajara: 'GDL', havana: 'HAV', nassau: 'NAS', 'montego bay': 'MBJ',
  kingston: 'KIN', 'punta cana': 'PUJ', 'santo domingo': 'SDQ', aruba: 'AUA', curacao: 'CUR',
  bridgetown: 'BGI', 'guatemala city': 'GUA', 'san salvador': 'SAL', 'belize city': 'BZE',
  // South America
  bogota: 'BOG', medellin: 'MDE', cartagena: 'CTG', lima: 'LIM', cusco: 'CUZ', quito: 'UIO',
  montevideo: 'MVD',
}

/** Lower case, no accents, no punctuation: "São Paulo, Brazil" becomes "sao paulo". */
const key = (name: string): string =>
  (name.split(',')[0] ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z]+/g, ' ')
    .trim()

/** The IATA code for a city name, or null when the table does not have it. */
export function cityCode(name: string): string | null {
  const city = key(name)
  return Object.hasOwn(CITY_CODES, city) ? (CITY_CODES[city] ?? null) : null
}
