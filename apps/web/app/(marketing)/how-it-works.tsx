const steps = [
  {
    title: "Add documents",
    body: "Upload PDF, Word, Excel, CSV, HTML, text or Markdown files, or import a web page by its address.",
  },
  {
    title: "Ask a question",
    body: "RAG Chat searches only your documents and picks the passages that match your question.",
  },
  {
    title: "Check the source",
    body: "Open a citation to read the passage the answer came from, with the cited text highlighted.",
  },
];

export function HowItWorks() {
  return (
    <section aria-labelledby="how-it-works" className="flex flex-col gap-6">
      <h2 id="how-it-works" className="text-2xl font-semibold tracking-tight">
        How it works
      </h2>
      <ol className="grid gap-4 md:grid-cols-3">
        {steps.map((step) => (
          <li key={step.title} className="flex flex-col gap-2 rounded-xl border bg-card p-6">
            <h3 className="font-semibold">{step.title}</h3>
            <p className="text-sm text-muted-foreground">{step.body}</p>
          </li>
        ))}
      </ol>
    </section>
  );
}
