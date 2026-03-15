export type VoiceCredentialRecord = {
  credentialId: string;
  provider: string;
  preview: string;
  kind?: "shared" | "stt" | "tts";
  baseUrl?: string;
  source: "profile";
};

export type VoiceProviderVoiceRecord = {
  voiceId: string;
  name: string;
  category?: string;
  previewUrl?: string;
  accent?: string;
  gender?: string;
  age?: string;
  description?: string;
  useCase?: string;
};

export type VoiceCredentialUpsertRequest = {
  provider: string;
  apiKey: string;
  profileName?: string;
  credentialId?: string;
  kind?: "shared" | "stt" | "tts";
  baseUrl?: string;
};
