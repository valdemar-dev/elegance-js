
/**
 * This is the root layout of your site.
 *
 * Each directory can have one layout, and it applies recursively.
 * A layout wraps the page or the next layout below it.
 *
 * Use the `child` function where the inner content should render.
 */

export const document = {
    lang: "en",
};

export function metadata() {
    return [
        <link rel="stylesheet" href="/index.css" />,
    ];
}

export default function Layout({ child }: { child: () => VirtualNode }) {
    return <div class="site-shell">
        {child()}
    </div>;
}
