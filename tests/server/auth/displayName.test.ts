import { describe, expect, it } from "vitest";
import {
  DISPLAY_NAME_PATTERN,
  generateSuggestedDisplayName,
  validateDisplayName,
} from "@/server/identity/displayName";

describe("Display name rules (S3 / D7)", () => {
  it("accepts valid 3-16 character names with letters, digits, and underscore", () => {
    const validNames = [
      "abc",
      "Striker_99",
      "TopBins2026",
      "A_1",
      "Player_123456789",
      "Zidane10",
    ];
    for (const name of validNames) {
      expect(DISPLAY_NAME_PATTERN.test(name)).toBe(true);
      expect(validateDisplayName(name)).toBe(name);
    }
  });

  it("rejects wrong length, spaces, symbols, or non-strings with INVALID_DISPLAY_NAME", () => {
    const invalidInputs: unknown[] = [
      null,
      undefined,
      1234,
      "",
      "ab",
      "a".repeat(17),
      "has space",
      "dash-name",
      "dot.name",
      "emoji⚽",
      "Striker!",
      " Striker",
      "Striker ",
    ];
    for (const input of invalidInputs) {
      expect(() => validateDisplayName(input), `reject ${String(input)}`).toThrowError(
        expect.objectContaining({ statusCode: 400, code: "INVALID_DISPLAY_NAME" })
      );
    }
  });

  it("refuses reserved names and simple digit/underscore disguises with NAME_NOT_ALLOWED", () => {
    const reserved = [
      "admin",
      "ADMIN",
      "Adm1n",
      "a_d_m_i_n",
      "admin_99",
      "fc_admin",
      "moderator",
      "M0d3r4t0r",
      "Mod_1",
      "krillion",
      "Kr1ll10n",
      "k_r_i_l_l_i_o_n",
      "krillion_fc",
      "official",
      "0ff1c1al",
      "official_news",
      "system",
      "5y5t3m",
      "support",
      "supp0rt",
      "fk_support",
      "staff_01",
      "owner_fc",
    ];
    for (const name of reserved) {
      expect(() => validateDisplayName(name), `refuse reserved ${name}`).toThrowError(
        expect.objectContaining({ statusCode: 400, code: "NAME_NOT_ALLOWED" })
      );
    }
  });

  it("refuses English and Indonesian rude words and simple disguises with NAME_NOT_ALLOWED", () => {
    const rude = [
      "fuck",
      "f_u_c_k",
      "f0ck",
      "fuuuuck",
      "superfuck",
      "nanjing_anjing",
      "shit",
      "sh1t",
      "sh_1_t",
      "bitch",
      "b1tch",
      "a55",
      "a_s_s",
      "a55h0le",
      "cunt",
      "c_u_n_t",
      "anjing",
      "anj1ng",
      "a_n_j_1_n_g",
      "bangsat",
      "b4ng54t",
      "kontol",
      "k0nt0l",
      "k_0_n_t_0_l",
      "goblok",
      "g0bl0k",
      "jancok",
      "j4nc0k",
      "memek",
      "m3m3k",
      "ngentot",
      "ng3nt0t",
      "tolol",
      "t0l0l",
      "asu",
      "a_s_u",
      "asu99",
    ];
    for (const name of rude) {
      expect(() => validateDisplayName(name), `refuse rude ${name}`).toThrowError(
        expect.objectContaining({ statusCode: 400, code: "NAME_NOT_ALLOWED" })
      );
    }
  });

  it("allows harmless English, Indonesian, and football words that merely contain blocked substrings", () => {
    const harmless = [
      "Arsenal",
      "Arsenal99",
      "AssistKing",
      "Passer10",
      "ClassicFC",
      "Scunthorpe",
      "Peacock",
      "Captain10",
      "PantaiFC",
      "Santai99",
      "Kasus01",
      "Pasukan",
      "Modric10",
      "Botafogo",
      "Badminton",
      "Analyst7",
      "Titan99",
      "SussexFC",
      "Capitano",
      "Coklat9",
      "GrassPitch",
      "DeVrij6",
      "Fukuda9",
      "FukuokaFC",
      "Nazir_07",
      "Yoshito10",
      "NanjingFC",
    ];
    for (const name of harmless) {
      expect(validateDisplayName(name), `allow harmless ${name}`).toBe(name);
    }
  });

  it("generates valid football-themed suggested names without external user data", () => {
    const names = new Set<string>();
    for (let i = 0; i < 40; i += 1) {
      const candidate = generateSuggestedDisplayName();
      expect(validateDisplayName(candidate)).toBe(candidate);
      expect(candidate).toMatch(/^[A-Za-z_]+[0-9]{2,4}$/);
      names.add(candidate.toLowerCase());
    }
    expect(names.size).toBeGreaterThan(20);
  });
});
