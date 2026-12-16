import {
  SpeechSynthesisError,
  type CloudSpeechSynthesisProvider,
  type SpeechSynthesisRequest,
  type SpeechSynthesisCatalog,
  type SpeechSynthesisWord,
} from "@t3tools/contracts";
import {
  CloudSpeechError,
  type CloudSpeechModel,
  type ServerSettingsError,
  type CloudSpeechKeys,
  type CloudSpeechProvider,
  type SecretReference,
  type SpeechAudioEncoding,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as ServerSettings from "../serverSettings.ts";
import type { SpeechInvalidAudioError } from "./SpeechService.ts";

/**
 * MP3 audio, the words of the request text that the audio so far speaks, or the mono PCM that
 * MP3 was encoded from, starting `startSeconds` into the stream, for timing words it lacks.
 */
export type SpeechSynthesisPart =
  | Uint8Array
  | { readonly words: ReadonlyArray<SpeechSynthesisWord> }
  | {
      readonly pcm: Int16Array;
      readonly rate: number;
      readonly startSeconds: number;
      /** The request text this audio speaks, which word timing aligns it to. */
      readonly span: { readonly start: number; readonly end: number };
    };

export class CloudSpeech extends Context.Service<
  CloudSpeech,
  {
    readonly synthesisModels: (
      provider: CloudSpeechSynthesisProvider,
    ) => Effect.Effect<SpeechSynthesisCatalog, SpeechSynthesisError | ServerSettingsError>;
    /** MP3 that streams through as the provider produces it, with word timings where it has them. */
    readonly stream: (
      provider: CloudSpeechSynthesisProvider,
      request: SpeechSynthesisRequest,
    ) => Stream.Stream<SpeechSynthesisPart, SpeechSynthesisError | ServerSettingsError>;
    readonly configured: Effect.Effect<CloudSpeechKeys, ServerSettingsError>;
    /** OpenRouter's public transcription catalog, cached briefly on this server. */
    readonly models: Effect.Effect<ReadonlyArray<CloudSpeechModel>, CloudSpeechError>;
    readonly setKey: (
      provider: CloudSpeechProvider,
      key: Redacted.Redacted<string> | SecretReference | null,
    ) => Effect.Effect<void, ServerSettingsError>;
    readonly transcribe: (
      provider: CloudSpeechProvider,
      pcm: Uint8Array,
      options: SpeechTranscriptionOptions,
      model?: string | undefined,
      encoding?: SpeechAudioEncoding,
    ) => Effect.Effect<string, CloudSpeechError | SpeechInvalidAudioError | ServerSettingsError>;
  }
>()("t3/speech/CloudSpeech") {}

// [fork:lockdown] Upstream uploads the recording (prompt text before it is typed) to OpenAI, xAI,
// OpenRouter or ElevenLabs, and sends the text it reads aloud (thread messages) to xAI, OpenRouter
// or ElevenLabs, all outside a provider harness. This fork refuses every call without a request and
// does not advertise cloudVoiceTranscription (ServerEnvironment.ts). Tripwire: CloudSpeech.test.ts.
export const layer = Layer.effect(
  CloudSpeech,
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const refused = (provider: CloudSpeechProvider) =>
      new CloudSpeechError({ provider, reason: "unavailable" });
    const refusedSynthesis = (provider: CloudSpeechSynthesisProvider) =>
      new SpeechSynthesisError({ provider, reason: "unavailable" });
    return CloudSpeech.of({
      configured: Effect.succeed({
        openai: false,
        xai: false,
        openrouter: false,
        elevenlabs: false,
      }),
      models: Effect.fail(refused("openrouter")),
      setKey: Effect.fn("CloudSpeech.setKey")(function* (provider, key) {
        yield* settings.updateSettings({
          cloudSpeechCredentials: {
            [provider]: Redacted.isRedacted(key) ? Redacted.value(key) : (key ?? ""),
          },
        });
      }),
      transcribe: Effect.fn("CloudSpeech.transcribe")(function* (provider) {
        return yield* refused(provider);
      }),
      synthesisModels: Effect.fn("CloudSpeech.synthesisModels")(function* (provider) {
        return yield* refusedSynthesis(provider);
      }),
      stream: (provider) => Stream.fail(refusedSynthesis(provider)),
    });
  }),
);
