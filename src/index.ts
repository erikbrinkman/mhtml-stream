import { toByteArray } from "base64-js";
import { Headers, type MhtmlHeaders } from "./headers.js";
import {
  bytesEqual,
  collect,
  decodeBase64,
  decodeBinary,
  decodeIdentity,
  decodeQuotedPrintable,
  isHexDigit,
  splitStream,
  trimPadding,
} from "./utils.js";

export type { MhtmlHeaders };

// NOTE we use this for ascii because it's faster than manual, but may cause
// unexpected errors if the assumption is violated
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** decode a q-encoded token */
function decodeQEncoding(text: string): Uint8Array {
  const res = new Uint8Array(text.length);
  let destInd = 0;
  for (let ind = 0; ind < text.length; ++ind) {
    const code = text.charCodeAt(ind);
    let val: number;
    if (code >= 128) {
      throw new Error("non-ascii character in q-encoding");
    } else if (code === 95) {
      // Q encoding replaces underscore with space
      val = 32;
    } else if (code === 61) {
      // encoded character
      const high = text.charCodeAt(++ind);
      const low = text.charCodeAt(++ind);
      if (!isHexDigit(high) || !isHexDigit(low)) {
        throw new Error("invalid hex escape in q-encoding");
      }
      val = parseInt(String.fromCharCode(high, low), 16);
    } else {
      // residual ascii
      val = code;
    }
    res[destInd++] = val;
  }
  return res.subarray(0, destInd);
}

// the charset may end in a language tag, per RFC 2231
const encodedWord = /=\?([^?\s*]+)(?:\*[^?\s]*)?\?([BQ])\?([^?\s]*)\?=/gi;
// whitespace between encoded words isn't part of the text, per RFC 2047
const encodedWords = new RegExp(
  `${encodedWord.source}(?:\\s*${encodedWord.source})*`,
  "gi",
);

/**
 * decode a run of encoded words
 *
 * Bytes of neighboring words in the same charset are joined before decoding,
 * since Chrome splits long titles in the middle of characters. A run that can't
 * be decoded is kept as is.
 */
function decodeWords(words: string): string {
  let res = "";
  let last = "";
  let textDecoder = new TextDecoder();
  try {
    for (const [, charset, encoding, text] of words.matchAll(encodedWord)) {
      const label = charset!.toLowerCase();
      if (label !== last) {
        res += textDecoder.decode();
        textDecoder = new TextDecoder(label);
        last = label;
      }
      const bytes =
        encoding!.toUpperCase() === "Q"
          ? decodeQEncoding(text!)
          : toByteArray(text!);
      res += textDecoder.decode(bytes, { stream: true });
    }
    return res + textDecoder.decode();
  } catch {
    return words;
  }
}

/** decode every encoded word in a header value */
function decodeValue(value: string): string {
  return value.replace(encodedWords, decodeWords);
}

/**
 * parse headers from line delimited buffers
 *
 * @remarks
 * This is not fully compatible header parsing, since we overwrite identical
 * keys instead of storing multiple
 */
async function parseHeaders(
  iter: AsyncIterator<Uint8Array>,
): Promise<MhtmlHeaders> {
  const headers = new Headers();
  let key = "";
  let val = "";
  for (;;) {
    const { done, value } = await iter.next();
    if (done) {
      throw new Error(
        "didn't find an empty line to signify the end of header parsing",
      );
    }
    const line = decoder.decode(value);
    if (/^\s/.test(line)) {
      // header folded
      val += line.substring(1);
    } else {
      if (key) {
        headers.append(key, decodeValue(val.trim()));
      }
      if (line) {
        const delim = line.indexOf(":");
        if (delim === -1) {
          throw new Error(
            `header line didn't have key-value delimiter: "${line}"`,
          );
        }
        key = line.slice(0, delim);
        val = line.slice(delim + 1);
      } else {
        return headers;
      }
    }
  }
}

/** a file that was encoded in MHTML format */
export interface MhtmlFile {
  /** the files's headers */
  headers: MhtmlHeaders;
  /** the file's content */
  content: Uint8Array;
}

/** The decoder of any Content-Transfer-Encoding
 *
 * @param lines - each line of raw bytes
 * @returns data - decoded lines
 */
export type Decoder = (
  lines: AsyncIterable<Uint8Array>,
) => AsyncIterable<Uint8Array>;

// Default decoders
const defaultDecoders = new Map<string, Decoder>([
  ["7bit", decodeIdentity],
  ["base64", decodeBase64],
  ["quoted-printable", decodeQuotedPrintable],
  ["8bit", decodeIdentity],
  ["binary", decodeBinary],
]);

/**
 * extract the boundary condition from a multipart header
 *
 * returns the boundary and terminating condition as Uint8Arrays
 */
function getBoundary(headers: MhtmlHeaders): [Uint8Array, Uint8Array] {
  const contentType = headers.get("Content-Type");
  if (contentType === null) {
    throw new Error(
      `first headers didn't contain a content type: ${JSON.stringify(
        Object.fromEntries(headers),
      )}`,
    );
  }
  let bound: string | undefined;
  let multipart = false;
  for (const field of contentType.split(/\s*;\s*/)) {
    // the media type and the boundary parameter name are case-insensitive, but
    // the boundary value itself is not, so match on a lowercased copy
    const lower = field.toLowerCase();
    if (lower.startsWith("multipart/")) {
      multipart = true;
    } else if (lower.startsWith("boundary=")) {
      bound = field.slice(9);
      if (bound.startsWith('"') && bound.endsWith('"')) {
        bound = bound.slice(1, -1);
      }
    }
  }
  if (!multipart || bound === undefined) {
    throw new Error(
      `first content type header didn't contain 'multipart/...' and a boundary string`,
    );
  }

  const boundary = encoder.encode(`--${bound}`);
  const terminus = encoder.encode(`--${bound}--`);
  return [boundary, terminus];
}

/** options for mhtml parsing */
export interface ParseOptions {
  /**
   * custom decoders keyed by (lowercased) Content-Transfer-Encoding
   *
   * Use these to handle an encoding the defaults don't, or to override one. A
   * {@link Decoder} turns the CRLF-split lines of a part into its decoded
   * bytes; the parser strips the CRLFs when splitting, so a passthrough decoder
   * re-emits them between lines:
   *
   * ```ts
   * const crlf = new Uint8Array([13, 10]);
   * const decoderOverrides = new Map([
   *   ["binary", async function* (lines) {
   *     let first = true;
   *     for await (const line of lines) {
   *       if (!first) yield crlf;
   *       first = false;
   *       yield line;
   *     }
   *   }],
   * ]);
   * ```
   */
  decoderOverrides?: Map<string, Decoder>;
}

/**
 * parse a readable stream into an async iterator of MHTML files
 *
 * decoderOverrides can be used to overwrite default encoders or specify your
 * own if a Content-Transfer-Encoding isn't handled properly
 */
export async function* parseMhtml(
  stream: AsyncIterable<Uint8Array>,
  { decoderOverrides = new Map() }: ParseOptions = {},
): AsyncIterableIterator<MhtmlFile> {
  // initial setup
  const decoders = new Map([
    ...defaultDecoders.entries(),
    ...decoderOverrides.entries(),
  ]);
  const crlf = new Uint8Array([13, 10]);
  const lines = splitStream(stream, crlf);

  let bound = null;
  let cont = true;

  try {
    while (cont) {
      // parse out headers and get encoding for content
      const headers = await parseHeaders(lines);
      const [boundary, terminus] = bound ?? (bound = getBoundary(headers));

      const encoding = (
        headers.get("Content-Transfer-Encoding") ?? "7bit"
      ).toLowerCase();
      const decode = decoders.get(encoding);
      if (decode === undefined) {
        throw new Error(`unhandled encoding type: ${encoding}`);
      }

      // create line iterator that only iterates over content lines (checking for
      // the boundaries), then pass into decoder
      const content = await collect(
        decode({
          [Symbol.asyncIterator]() {
            return {
              async next(): Promise<IteratorResult<Uint8Array>> {
                const { done, value } = await lines.next();
                if (done) {
                  throw new Error(
                    `stream didn't end with the appropriate termination boundary: ${decoder.decode(
                      terminus,
                    )}`,
                  );
                }
                // delimiter lines may be padded with whitespace, per RFC 2046
                const trimmed = trimPadding(value);
                if (bytesEqual(trimmed, boundary)) {
                  return { done: true, value: undefined };
                } else if (bytesEqual(trimmed, terminus)) {
                  cont = false;
                  return { done: true, value: undefined };
                } else {
                  return { value };
                }
              },
            };
          },
        }),
      );

      yield { headers, content };
    }
  } finally {
    // closes the source, e.g. so a ReadableStream doesn't stay locked
    await lines.return?.();
  }
}
