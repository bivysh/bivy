// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
import { parseComponentDirective } from "@bivy/core";

// Read-aloud helpers. Browser synthesis remains the free/on-device option;
// OpenAI speech is requested through the node by the chat component.

export type SpeechReader = "browser" | "openai";
export type SpeechTone = "natural" | "calm" | "warm" | "energetic" | "professional";
export interface SpeechPreferences {
  reader: SpeechReader;
  browserVoice: string;
  rate: number;
  openaiVoice: string;
  tone: SpeechTone;
  /** Auto-send on silence and loop listen → read reply → listen. */
  handsFree: boolean;
  /** Read concise assistant turn summaries aloud while hands-free is active. */
  autoReadReplies: boolean;
  /** Allow spoken "Approve" / "Deny" on non-critical approval prompts while hands-free. */
  voiceApprovals: boolean;
}

const STORAGE_KEY = "bivy.speech.preferences.v1";
const DEFAULTS: SpeechPreferences = {
  reader: "browser",
  browserVoice: "",
  rate: 1,
  openaiVoice: "coral",
  tone: "natural",
  handsFree: false,
  autoReadReplies: true,
  voiceApprovals: true,
};

export const OPENAI_VOICES = ["alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse"] as const;
export const SPEECH_TONES: Array<{ id: SpeechTone; label: string; instructions: string }> = [
  { id: "natural", label: "Natural", instructions: "Speak naturally and conversationally, with clear phrasing and subtle expression." },
  { id: "calm", label: "Calm", instructions: "Speak calmly and evenly at a relaxed pace, with a reassuring tone." },
  { id: "warm", label: "Warm", instructions: "Speak with a warm, friendly, empathetic tone." },
  { id: "energetic", label: "Energetic", instructions: "Speak with upbeat energy and engaging emphasis, without sounding exaggerated." },
  { id: "professional", label: "Professional", instructions: "Speak clearly and confidently in a polished, professional tone." },
];

export function getSpeechPreferences(): SpeechPreferences {
  try {
    const value = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}") as Partial<SpeechPreferences>;
    return {
      reader: value.reader === "openai" ? "openai" : "browser",
      browserVoice: typeof value.browserVoice === "string" ? value.browserVoice : "",
      rate: typeof value.rate === "number" && value.rate >= 0.7 && value.rate <= 1.5 ? value.rate : 1,
      openaiVoice: (OPENAI_VOICES as readonly string[]).includes(value.openaiVoice || "") ? value.openaiVoice! : DEFAULTS.openaiVoice,
      tone: SPEECH_TONES.some((tone) => tone.id === value.tone) ? value.tone! : DEFAULTS.tone,
      handsFree: value.handsFree === true,
      autoReadReplies: value.autoReadReplies !== false,
      voiceApprovals: value.voiceApprovals !== false,
    };
  } catch { return { ...DEFAULTS }; }
}

export function setSpeechPreferences(value: SpeechPreferences): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
}

export function speechToneInstructions(tone: SpeechTone): string {
  return SPEECH_TONES.find((item) => item.id === tone)?.instructions ?? "Speak naturally and conversationally.";
}

export function speechSynthesisSupported(): boolean {
  return typeof window !== "undefined" && "speechSynthesis" in window && typeof SpeechSynthesisUtterance !== "undefined";
}

export function readAloudSupported(): boolean {
  return typeof window !== "undefined" && (speechSynthesisSupported() || typeof Audio !== "undefined");
}

/** Strip markdown down to speakable prose rather than reading its punctuation. */
export function markdownToSpeech(md: string): string {
  return md
    // A component directive is markup, not prose: read its caption if it has
    // one, the way an image's alt text is read below, and otherwise say
    // nothing. Without this, read-aloud speaks the whole directive — braces,
    // path and all. (A ```bivy spec needs no rule: the fence strip below
    // already removes it.)
    .split("\n")
    .map((line) => {
      const directive = parseComponentDirective(line);
      if (!directive) return line;
      const caption = directive.attrs.caption;
      return typeof caption === "string" ? caption : "";
    })
    .join("\n")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/^\s{0,3}([-*+]|\d+\.)\s+/gm, "")
    .replace(/^\s{0,3}([-*_])\s*\1\s*\1[\s\S]*?$/gm, "")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(\*|_)(.*?)\1/g, "$2")
    .replace(/~~(.*?)~~/g, "$2")
    .replace(/\|/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

/**
 * Turn an assistant Markdown reply into a brief, natural spoken summary for
 * Hands-Free mode: strips fenced code blocks, Markdown tables, raw URLs, and
 * deep file path prefixes, then trims cleanly at a sentence boundary.
 */
export function markdownToConciseSpeech(md: string, maxChars = 480): string {
  const withoutTables = md
    .split("\n")
    .filter((line) => !/^\s*\|.*\|\s*$/.test(line))
    .join("\n");
  const hadCodeBlock = /```[\s\S]*?```/.test(withoutTables);
  const plain = markdownToSpeech(withoutTables)
    .replace(/https?:\/\/\S+/gi, "")
    // Shorten long POSIX paths (/a/b/c/file.ts -> file.ts) so speech stays natural.
    .replace(/(?:\/[A-Za-z0-9._-]+){2,}\/([A-Za-z0-9._-]+)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (!plain) return hadCodeBlock ? "Done. I updated the code." : "";
  if (plain.length <= maxChars) return plain;
  const slice = plain.slice(0, maxChars);
  const lastStop = Math.max(slice.lastIndexOf(". "), slice.lastIndexOf("! "), slice.lastIndexOf("? "));
  if (lastStop >= Math.floor(maxChars * 0.45)) return slice.slice(0, lastStop + 1).trim();
  const lastSpace = slice.lastIndexOf(" ");
  return `${(lastSpace > 40 ? slice.slice(0, lastSpace) : slice).trim()}…`;
}

const APPROVE_PHRASES = new Set([
  "approve", "approved", "allow", "yes", "yes approve", "yes allow", "go ahead", "confirm", "accept",
]);
const DENY_PHRASES = new Set([
  "deny", "denied", "reject", "no", "no deny", "cancel", "decline", "dont allow", "do not allow",
]);

/**
 * Parse a short spoken approval command ("approve", "allow", "deny", "reject").
 * Only matches brief exact phrases so ordinary coding prompts that happen to
 * contain "yes" or "no" are never misinterpreted as approval decisions.
 */
export function parseVoiceApprovalCommand(transcript: string): "approve" | "deny" | null {
  const normalized = transcript
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized || normalized.split(" ").length > 4) return null;
  if (APPROVE_PHRASES.has(normalized)) return "approve";
  if (DENY_PHRASES.has(normalized)) return "deny";
  return null;
}
