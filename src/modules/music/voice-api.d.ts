declare module "@discordjs/voice" {
  export const AudioPlayerStatus: { Idle: string; Playing: string };
  export const NoSubscriberBehavior: { Pause: string };
  export const StreamType: { OggOpus: string };
  export const VoiceConnectionStatus: { Ready: string; Disconnected: string };
  export interface AudioPlayer {
    state: { status: string };
    on(event: string, listener: (error: Error) => void): this;
    pause(): boolean;
    unpause(): boolean;
    stop(force?: boolean): boolean;
    play(resource: unknown): void;
  }
  export interface VoiceConnection {
    state: { status: string };
    on(event: string, listener: (...args: any[]) => void): this;
    subscribe(player: AudioPlayer): void;
    rejoin(): boolean;
    destroy(): void;
  }
  export function createAudioPlayer(options?: unknown): AudioPlayer;
  export function createAudioResource(stream: NodeJS.ReadableStream, options?: unknown): unknown;
  export function entersState(connection: VoiceConnection | AudioPlayer, status: string, timeout: number): Promise<unknown>;
  export function joinVoiceChannel(options: unknown): VoiceConnection;
}
