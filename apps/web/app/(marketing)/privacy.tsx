const points = [
  "Your documents live in your own workspace. Search, answers and file downloads are limited to it, so other accounts cannot reach them.",
  "To read, search and answer, RAG Chat processes your documents on Cloudflare, including with AI models on Cloudflare Workers AI.",
  "RAG Chat's own log entries leave out your document text, questions, answers, filenames and imported links. The hosting platform's request logs record web addresses, which can include words you type into library search.",
  "The site loads no third-party analytics or trackers.",
  "When you delete a document, its stored files and passages are removed, chat answers that cite it are replaced with a notice, and you get a receipt. Cloudflare's database history can keep copies for up to 30 days.",
  "Deleting your account is not built yet.",
  "Everyone with the shared demo login uses one account. They see the same documents and chats, including anything you add or ask there. Sign up for your own private workspace.",
];

export function Privacy() {
  return (
    <section aria-labelledby="privacy" className="flex flex-col gap-6">
      <h2 id="privacy" className="text-2xl font-semibold tracking-tight">
        Privacy, in plain words
      </h2>
      <ul className="list-disc space-y-3 pl-5 text-muted-foreground">
        {points.map((point) => (
          <li key={point}>{point}</li>
        ))}
      </ul>
    </section>
  );
}
