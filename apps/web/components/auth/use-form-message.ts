"use client";

import { useEffect, useRef, useState } from "react";

interface FormError {
  message: string;
  requestId: string | null;
}

/** Error message and request id, plus a ref for the live region, which receives focus when a message appears. */
export function useFormMessage() {
  const [error, setError] = useState<FormError | null>(null);
  const regionRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (error) regionRef.current?.focus();
  }, [error]);

  function setMessage(message: string | null, requestId: string | null = null) {
    setError(message === null ? null : { message, requestId });
  }

  return { message: error?.message ?? null, requestId: error?.requestId ?? null, setMessage, regionRef };
}
