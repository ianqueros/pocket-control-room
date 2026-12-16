# Theme

`theme.ts` holds every color, radius and font token of the app. Components use the tokens only, through Tailwind classes (`text-primary`, `bg-muted`, `rounded-md`) or CSS variables (`var(--primary)`). Tailwind's default palette is off, so a class such as `text-red-500` does not exist.

## Change a color

1. Edit the value in `theme.ts`. Use `#rrggbb`.
   - `brand.primary` (neon green) and `brand.secondary` (magenta): accents, links, focus, active states.
   - `status.*`: check status colors. Keep them apart from the brand colors and from each other.
   - `schemes.dark` and `schemes.light`: backgrounds, surfaces, text and borders.
2. Rebuild (`pnpm build`) or redeploy (`scripts/deploy.sh`).

Dark is the main theme. The light theme follows the system setting. You set the brand and status colors once: for each scheme, `tokens.ts` keeps a color as it is when its text contrast is at least `minContrast` on the background, card and muted surfaces. If not, it changes only the lightness, just far enough. So a bright color stays bright in dark mode and becomes a darker shade of the same hue in light mode.

## Where the tokens go

- `tokens.ts` turns the config into CSS variables (`themeCss`) and resolved colors per scheme (`palette`).
- The Vite plugin in `vite.config.ts` serves the variables as `virtual:pocket-theme.css`. It also writes the browser `theme-color` tags and the web manifest colors.
- `style.css` maps the variables to Tailwind colors, fonts and radii (`@theme inline`).
- Mermaid diagrams use the same palette (`shared/markdown/mermaid.ts`).

`pnpm test` checks that text colors reach WCAG AA (4.5:1) on every surface in both schemes. The build fails if a color cannot reach `minContrast`.

The PWA icons in `public/icons/` are images with their own colors. Changing the theme does not change them.
