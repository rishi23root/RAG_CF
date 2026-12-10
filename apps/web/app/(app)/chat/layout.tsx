import type { ReactNode } from "react";
import { ChatScreen } from "@/components/chat/chat-screen";

// The screen lives in the layout so it stays mounted when /chat becomes /chat/<id> mid-answer.
export default function ChatLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <ChatScreen />
      {children}
    </>
  );
}
