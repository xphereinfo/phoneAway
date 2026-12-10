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

/**
 * Groups short sentences into natural context-aware chunks for Aura-2 TTS.
 * Sending normal 1–2 sentence replies (<= maxChunkChars) in a single Aura-2 request
 * avoids cold-start pitch resets and ~190 ms inter-sentence leading-silence seams,
 * while still chunking longer replies (like multi-item read-backs) for fast first audio.
 */
export function groupSentencesForTts(text: string, maxChunkChars = 220): string[] {
  const sentences = splitIntoSentences(text);
  if (sentences.length <= 1) return sentences;

  const fullText = sentences.join(" ");
  if (fullText.length <= maxChunkChars) {
    return [fullText];
  }

  const chunks: string[] = [];
  let current = "";
  for (const sentence of sentences) {
    if (!current) {
      current = sentence;
    } else if (current.length + 1 + sentence.length <= maxChunkChars) {
      current = `${current} ${sentence}`;
    } else {
      chunks.push(current);
      current = sentence;
    }
  }
  if (current) {
    chunks.push(current);
  }
  return chunks;
}
