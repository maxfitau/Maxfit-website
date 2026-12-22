/*
 * MaxFit public sign-up page.
 *
 * Anyone can open this — shared as a plain link, or with ?ref=<card id>
 * appended by a client's Refer a Friend QR. Then a banner shows who referred
 * them, and the backend records it on the Lead. Submitting posts
 * to the same Apps Script Web App the check-in page uses, with
 * action: "signup" so it's routed differently server-side. This only ever
 * adds a new row to Sessions Remaining as an "Enquiry" — it doesn't turn
 * someone into a real paying member on its own; that's still done by hand,
 * same as any other sign-up today.
 *
 * *** Uses the same Apps Script Web App URL as checkin.js — keep in sync. ***
 */
const APPS_SCRIPT_URL = "https://script.google.com/macros/s/AKfycbya8dm8g5eC4ldAbNYmMCccDCZ6K7encj_q4IzXtKMOpd007RMYhnR3_PJ2eL2gjVDQ/exec";

const params = new URLSearchParams(window.location.search);
const referralCode = (params.get("ref") || "").trim();

/*
 * Where the visitor came from, so the lead email can say so. Three things go
 * to the backend, which turns them into words (describeLeadSource_ in
 * Code.gs):
 *   - ?ref=  a client's Refer a Friend QR code or share link (sent above).
 *   - ?src=  a tag on a link Max shares himself, e.g. join.html?src=instagram.
 *   - the site the browser says they clicked from (document.referrer). Empty
 *     for QR codes, texts and most in-app browsers, which is why tagged links
 *     are worth using. Only the host is sent, never the full address.
 */
function sourceTag() {
  return (params.get("src") || "").toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(0, 30);
}

function referrerHost() {
  try {
    return document.referrer ? new URL(document.referrer).hostname.toLowerCase().slice(0, 60) : "";
  } catch (err) {
    return "";
  }
}

const els = {
  referral: document.getElementById("joinReferral"),
  form: document.getElementById("joinForm"),
  name: document.getElementById("joinName"),
  contact: document.getElementById("joinContact"),
  goals: document.getElementById("joinGoals"),
  interest: document.getElementById("joinInterest"),
  partnerField: document.getElementById("joinPartnerField"),
  mobile: document.getElementById("joinMobile"),
  gear: document.getElementById("joinGear"),
  suburbField: document.getElementById("joinSuburbField"),
  suburb: document.getElementById("joinSuburb"),
  partner: document.getElementById("joinPartner"),
  website: document.getElementById("joinWebsite"),
  submit: document.getElementById("joinSubmit"),
  error: document.getElementById("joinError"),
  success: document.getElementById("joinSuccess"),
  successText: document.getElementById("joinSuccessText"),
};

// One free-text field covers phone or email — this decides which the
// sheet's separate Phone/Email columns (and the email duplicate check) get.
const EMAIL_PATTERN = /\S+@\S+\.\S+/;
function splitContact(value) {
  return EMAIL_PATTERN.test(value) ? { phone: "", email: value } : { phone: value, email: "" };
}

/** ?ref= is a client's card id: find them on Sessions Remaining. A referred friend's first 1-on-1 is free. */
async function showReferralBanner() {
  if (!referralCode) return;

  try {
    const { rows, col } = await fetchSheet();
    const wanted = slugify(referralCode);
    const match = col.name >= 0 && rows.find((r) => r[col.name] && slugify(r[col.name]) === wanted);
    if (!match) return;
    els.referral.textContent = `Referred by ${match[col.name].trim()} — your first 1-on-1 is free`;
    els.referral.hidden = false;
  } catch (err) {
    // Sheet unreachable — just skip the banner, don't block sign-up.
  }
}

// The pricing cards link here with ?interest=duo (and so on), so the choice is already made.
function syncPartnerField() {
  els.partnerField.hidden = els.interest.value !== "duo";
}
(function preselectInterest() {
  const wanted = new URLSearchParams(window.location.search).get("interest");
  if (wanted && Array.from(els.interest.options).some((o) => o.value === wanted)) els.interest.value = wanted;
  syncPartnerField();
})();
els.interest.addEventListener("change", syncPartnerField);

// "I come to you" (2026-12-13): ticking Mobile shows an optional suburb. A suburb outside Max's
// area is never blocked: he decides. The site's "Book a session at your place" link opens
// with ?mobile=1 so it's already ticked.
function syncSuburbField() {
  els.suburbField.hidden = !els.mobile.checked;
}
if (params.get("mobile") === "1") els.mobile.checked = true;
syncSuburbField();
els.mobile.addEventListener("change", syncSuburbField);

els.form.addEventListener("submit", async (event) => {
  event.preventDefault();

  const name = els.name.value.trim();
  const contact = els.contact.value.trim();
  const goals = els.goals.value.trim();
  els.error.hidden = true;

  if (!name || !contact) {
    els.error.textContent = "Add your name and a phone number or email.";
    els.error.hidden = false;
    return;
  }

  const { phone, email } = splitContact(contact);

  els.submit.disabled = true;
  els.submit.textContent = "Signing Up…";

  let result;
  try {
    const res = await fetch(APPS_SCRIPT_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" }, // avoids a CORS preflight
      body: JSON.stringify({
        action: "signup",
        name,
        phone,
        email,
        goals,
        interest: els.interest.value,
        partnerName: els.interest.value === "duo" ? els.partner.value.trim() : "",
        extras: [els.mobile.checked ? "mobile" : "", els.gear.checked ? "gear" : ""].filter(Boolean),
        suburb: els.mobile.checked ? els.suburb.value.trim() : "",
        referralCode,
        src: sourceTag(),
        fromHost: referrerHost(),
        website: els.website.value, // honeypot — real visitors never fill this
      }),
    });
    result = await res.json();
  } catch (err) {
    els.error.textContent = "Couldn't reach the sign-up system. Check your connection and try again.";
    els.error.hidden = false;
    els.submit.disabled = false;
    els.submit.textContent = "Sign Me Up";
    return;
  }

  if (result.status === "duplicate") {
    els.error.textContent = "Looks like you've already signed up — I'll be in touch.";
    els.error.hidden = false;
    els.submit.disabled = false;
    els.submit.textContent = "Sign Me Up";
    return;
  }

  if (result.status !== "success") {
    els.error.textContent = "Something went wrong — try again, or just text me directly.";
    els.error.hidden = false;
    els.submit.disabled = false;
    els.submit.textContent = "Sign Me Up";
    return;
  }

  els.successText.textContent = result.referrerName
    ? `Thanks to ${result.referrerName} for the referral — I'll be in touch shortly.`
    : "I'll be in touch shortly.";
  els.form.hidden = true;
  els.success.hidden = false;
});

/*
 * Partner offers (2026-12-22): links from the Bin Bright website open with
 * ?src=binbright, so show the BINBRIGHT deal. A client's referral banner,
 * if there is one, replaces this once it loads.
 */
const SOURCE_OFFERS = {
  binbright: "Bin Bright code BINBRIGHT: 50% off your first session",
};
(function showOfferBanner() {
  const offer = SOURCE_OFFERS[sourceTag()];
  if (!offer) return;
  els.referral.textContent = offer;
  els.referral.hidden = false;
})();

showReferralBanner();
