/**
 * Repara strings com dupla codificação UTF-8 -> Latin1 (ex: "TrÃªs" -> "Três", "SÃ£o" -> "São").
 * Usa TextDecoder('utf-8', { fatal: true }) para garantir que strings válidas nunca sejam corrompidas.
 */
export function fixMojibake(value: unknown): string {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (!str) return '';

  // Só tenta reparar se houver sequência típica de UTF-8 lido como Latin1 (Ã/Â seguido de char >= 0x80)
  if (!/[ÃÂ][\u0080-\u00FF]/.test(str)) {
    return str;
  }

  try {
    const bytes = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i);
      if (code > 0xff) return str;
      bytes[i] = code;
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return str;
  }
}

export function fixMojibakeNullable(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const fixed = fixMojibake(value).trim();
  return fixed ? fixed : null;
}
