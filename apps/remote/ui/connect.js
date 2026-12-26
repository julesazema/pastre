// Asks for the computer's address, then keeps trying the saved one at each start: the
// computer may be asleep, or Tailscale not up yet.
const { invoke } = window.__TAURI__.core;
const RETRY_MS = 4000;
const form = document.getElementById("form");
const address = document.getElementById("address");
const message = document.getElementById("message");
const go = document.getElementById("go");
let retry;

function say(text, error) {
  message.textContent = text;
  message.className = error ? "error" : "";
}

async function connect(again) {
  clearTimeout(retry);
  const typed = address.value;
  go.disabled = true;
  if (!again) say("Connecting…");
  try {
    await invoke("connect", { address: typed });
  } catch (e) {
    say(again === undefined ? String(e) : `${e} Trying again…`, true);
    // Until the address is edited.
    if (again !== undefined) retry = setTimeout(() => connect(true), RETRY_MS);
  }
  go.disabled = false;
}

form.addEventListener("submit", (e) => {
  e.preventDefault();
  void connect();
});
address.addEventListener("input", () => clearTimeout(retry));

invoke("saved_address").then((saved) => {
  if (saved) address.value = saved;
  if (saved && location.hash !== "#change") void connect(false);
  else address.select();
});
