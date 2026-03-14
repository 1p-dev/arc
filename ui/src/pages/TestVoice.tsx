import VoiceOrb from "@/components/voice/VoiceOrb";

export default function TestVoicePage() {
  const orbSize = 200;

  return (
    <div
      className="relative flex items-center justify-center min-h-[calc(100vh-4rem)] overflow-hidden"
      style={{ background: "#0c0e13" }}
    >
      <div
        className="absolute"
        style={{
          width: 500,
          height: 500,
          borderRadius: "50%",
          background: "radial-gradient(circle, rgba(40,50,80,0.08) 0%, transparent 70%)",
          top: "50%",
          left: "50%",
          transform: "translate(-50%, -50%)",
        }}
      />

      <div className="relative z-10">
        <VoiceOrb size={orbSize} />
      </div>
    </div>
  );
}
