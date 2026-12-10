import type { ReactNode } from "react";
import { ChatScreen } from "@/components/chat/chat-screen";
import { SourcePanelProvider } from "@/components/pdf-viewer/source-panel";

// The screen lives in the layout so it stays mounted when /chat becomes /chat/<id> mid-answer.
export default function ChatLayout({ children }: { children: ReactNode }) {
  return (
    <SourcePanelProvider>
      <ChatScreen />
      {children}
    </SourcePanelProvider>
  );
}
