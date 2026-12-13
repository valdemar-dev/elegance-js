
/**
 * This is a custom component. It is reusable, and most of its code is
 * shipped to the browser. Its view function generates the displayed HTML.
 *
 * Components can have atoms, which are per-instance reactive variables.
 * Whenever a component atom changes, that component calls view again.
 */
const Counter = component({
    atoms: {
        counter: 0,
    },
    view({ atoms: { counter } }) {
        return <button onClick={() => counter.value++}>
            Counter is at: {counter.value}
        </button>;
    },
});

/**
 * This is a global atom. Unlike component atoms, it is shared by every
 * component that reads it.
 */
const welcomeMessage = atom("Welcome to Elegance!");

/**
 * This is a page constructor. It runs on the server during render, and
 * whatever it returns becomes the body of the page.
 */
export default function Page() {
    return <div>
        <h1>
            {welcomeMessage.value}
        </h1>

        <p>
            Edit page.tsx to get started.
        </p>

        {Counter()}
    </div>;
}

/**
 * Metadata is merged into <head>, from the root layout downward.
 */
export function metadata() {
    return [
        <title>The real fun begins now!</title>,
    ];
}
