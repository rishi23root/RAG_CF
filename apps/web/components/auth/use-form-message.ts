"use client";

import { useEffect, useRef, useState } from "react";

/** Error message state plus a ref for the live region, which receives focus when a message appears. */
export function useFormMessage() {
  const [message, setMessage] = useState<string | null>(null);
  const regionRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (message) regionRef.current?.focus();
  }, [message]);

  return { message, setMessage, regionRef };
}
