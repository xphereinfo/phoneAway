/**
 * Splits reply text into speakable sentence chunks so TTS can begin on the first short
 * sentence immediately (Section 7 Step 8 & Section 8.2).
 */
export function splitIntoSentences(text: string): string[] {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (!cleaned) return [];

  // Split on sentence-ending punctuation followed by whitespace, keeping punctuation attached.
  const rawParts = cleaned.split(/(?<=[.!?])\s+/);
  return rawParts.map((part) => part.trim()).filter((part) => part.length > 0);
}
