/** Markdown imported as text (`with { type: "text" }`), such as the skill `oh-sponge guide` prints. */
declare module "*.md" {
  const text: string;
  export default text;
}
