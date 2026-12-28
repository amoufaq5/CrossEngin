/**
 * The Egyptian national ID number (الرقم القومي) and the tax registration number, as the Egyptian
 * facts carry them (ADR-0653).
 *
 * A national ID is 14 digits laid out as the Civil Status Organisation issues it:
 *
 * | Digits | Meaning |
 * |---|---|
 * | 1 | century of birth: `2` for 1900–1999, `3` for 2000–2099 |
 * | 2–7 | date of birth, `YYMMDD` |
 * | 8–9 | governorate of birth (`88` for a birth registered abroad) |
 * | 10–13 | serial within that day and governorate; the 13th digit is odd for a man, even for a woman |
 * | 14 | check digit |
 *
 * What is validated is what that layout states and can be checked without the issuer: the length, the
 * century digit, that the six date digits are a real calendar date, and that the governorate code is
 * one of the published codes. The check digit's algorithm is **not** published by the issuer, so it
 * is not checked; a number that passes here may still be one the registry never issued. Neither is
 * the sex digit checked, because the profile carries no sex to compare it with.
 *
 * The governorate codes are the ones commonly published for the layout (Cairo 01 … South Sinai 35,
 * 88 abroad). They were not confirmed against a Civil Status Organisation publication from this
 * environment.
 *
 * A tax registration number is the nine digits the Egyptian Tax Authority issues (written in groups
 * of three, `123-456-789`); it is stored as the nine digits. No check digit is published for it
 * either, so only the shape is validated.
 *
 * Messages name what is wrong, never the number.
 */

export const EG_NATIONAL_ID_PATTERN = /^[23]\d{13}$/;

/** Governorate-of-birth codes in digits 8–9, as commonly published. */
export const EG_NATIONAL_ID_GOVERNORATES: Readonly<Record<string, string>> = Object.freeze({
  "01": "Cairo",
  "02": "Alexandria",
  "03": "Port Said",
  "04": "Suez",
  "11": "Damietta",
  "12": "Dakahlia",
  "13": "Sharqia",
  "14": "Qalyubia",
  "15": "Kafr El Sheikh",
  "16": "Gharbia",
  "17": "Monufia",
  "18": "Beheira",
  "19": "Ismailia",
  "21": "Giza",
  "22": "Beni Suef",
  "23": "Fayoum",
  "24": "Minya",
  "25": "Asyut",
  "26": "Sohag",
  "27": "Qena",
  "28": "Aswan",
  "29": "Luxor",
  "31": "Red Sea",
  "32": "New Valley",
  "33": "Matrouh",
  "34": "North Sinai",
  "35": "South Sinai",
  "88": "Born abroad",
});

export interface EgNationalIdParts {
  /** The date of birth the number encodes, `YYYY-MM-DD`. */
  readonly birthDate: string;
  readonly governorateCode: string;
}

/**
 * The parts a valid number encodes, or the reason it is not one. The reason is a sentence about the
 * layout and never repeats the number.
 */
export function parseEgNationalId(
  raw: string,
):
  | { readonly ok: true; readonly parts: EgNationalIdParts }
  | { readonly ok: false; readonly reason: string } {
  if (!/^\d{14}$/.test(raw)) return { ok: false, reason: "must be 14 digits" };
  if (!EG_NATIONAL_ID_PATTERN.test(raw)) {
    return { ok: false, reason: "the first digit (century of birth) must be 2 or 3" };
  }
  const century = raw[0] === "2" ? 1900 : 2000;
  const year = century + Number(raw.slice(1, 3));
  const month = Number(raw.slice(3, 5));
  const day = Number(raw.slice(5, 7));
  const t = new Date(Date.UTC(year, month - 1, day));
  if (
    month < 1 ||
    month > 12 ||
    t.getUTCFullYear() !== year ||
    t.getUTCMonth() !== month - 1 ||
    t.getUTCDate() !== day
  ) {
    return { ok: false, reason: "digits 2 to 7 are not a calendar date of birth" };
  }
  const governorateCode = raw.slice(7, 9);
  if (EG_NATIONAL_ID_GOVERNORATES[governorateCode] === undefined) {
    return { ok: false, reason: "digits 8 and 9 are not a published governorate code" };
  }
  const birthDate = `${String(year)}-${raw.slice(3, 5)}-${raw.slice(5, 7)}`;
  return { ok: true, parts: { birthDate, governorateCode } };
}

/** Nine digits, optionally written in three groups of three separated by hyphens. */
export const EG_TAX_REGISTRATION_INPUT = /^(?:\d{9}|\d{3}-\d{3}-\d{3})$/;

/** The tax registration number as stored: the nine digits. */
export function normaliseEgTaxRegistrationNumber(raw: string): string {
  return raw.replace(/-/g, "");
}
