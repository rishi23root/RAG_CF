import { writeFixtures } from "../packages/rag/src/parse/testing/fixture-pdfs";

const written = await writeFixtures(new URL("../fixtures/pdfs/", import.meta.url));
for (const file of written) {
  console.log(`${file.name}.pdf ${file.bytes} bytes`);
}
