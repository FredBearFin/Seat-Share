/*
 * SeatShare application logic
 *
 * This script implements the core functionality for the SeatShare web app.
 * It separates concerns from the HTML and CSS files, handling UI state,
 * data persistence (Firebase or localStorage), and user interactions.
 *
 * To enable multi-user mode with Firebase:
 * 1) Create a Firebase project
 * 2) Enable Anonymous Auth and Firestore
 * 3) Replace the placeholders in the firebaseConfig object below with your project's settings.
 */

// Firebase configuration (replace these with your project's details)
const firebaseConfig = {
  apiKey: "YOUR_API_KEY",
  authDomain: "YOUR_PROJECT.web.app",
  projectId: "YOUR_PROJECT_ID",
  appId: "YOUR_APP_ID"
};

// Utility selectors and helpers
const $ = (sel, root = document) => root.querySelector(sel);
const el = (tag, opts = {}) => Object.assign(document.createElement(tag), opts);
const sleep = ms => new Promise(r => setTimeout(r, ms));

function toast(msg, ms = 2800) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add("hidden"), ms);
}

function randomCode(len = 6) {
  const alpha = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = "";
  for (let i = 0; i < len; i++) {
    out += alpha[Math.floor(Math.random() * alpha.length)];
  }
  return out;
}

async function hashPin(pin) {
  const enc = new TextEncoder().encode(pin);
  const buf = await crypto.subtle.digest("SHA-256", enc);
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("");
}

function seatsLeft(car, acceptedCount) {
  return Math.max(0, Number(car.seats || 0) - Number(acceptedCount || 0));
}

// Determine whether to use Firebase or localStorage based on presence of valid config
const USE_FIREBASE = (firebaseConfig && typeof firebaseConfig.apiKey === "string" && !firebaseConfig.apiKey.startsWith("YOUR_"));
const envBadge = $("#envBadge");
let authUser = {
  uid:
    "local_" +
    (localStorage.getItem("seatshare_uid") || (localStorage.setItem("seatshare_uid", crypto.randomUUID()), localStorage.getItem("seatshare_uid")))
};

let db = null;
if (USE_FIREBASE) {
  try {
    const app = firebase.initializeApp(firebaseConfig);
    db = firebase.firestore();
    firebase
      .auth()
      .signInAnonymously()
      .then(cred => {
        authUser = cred.user || authUser;
      })
      .catch(() => {
        /* fallback to local uid */
      });
    envBadge.textContent = "Firebase Live Mode";
    envBadge.classList.remove("local");
  } catch (e) {
    console.warn("Firebase init failed, staying in Local Demo Mode", e);
  }
}

/**
 * Data layer (Firestore or LocalStorage)
 * Provides an abstraction around storing and retrieving trips, cars and seat requests.
 */
const store = (function () {
  if (db) {
    // Firestore implementation
    const tripsCol = () => db.collection("trips");
    async function uniqueTripCode() {
      let code = "";
      let tries = 0;
      while (tries++ < 8) {
        code = randomCode(6);
        const doc = await tripsCol().doc(code).get();
        if (!doc.exists) return code;
      }
      throw new Error("Could not generate unique code; try again.");
    }
    async function createTrip({ name, organizer, cars }) {
      const code = await uniqueTripCode();
      await tripsCol()
        .doc(code)
        .set({ name, organizer, createdAt: firebase.firestore.FieldValue.serverTimestamp() });
      const carsCol = tripsCol().doc(code).collection("cars");
      for (const c of cars) {
        await carsCol.add({
          driver: c.driver,
          seats: Number(c.seats),
          label: c.label || "",
          pinHash: c.pinHash,
          createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });
      }
      return code;
    }
    async function getTrip(code) {
      const doc = await tripsCol().doc(code).get();
      if (!doc.exists) return null;
      return { id: doc.id, ...doc.data() };
    }
    function observeCars(code, cb) {
      return tripsCol()
        .doc(code)
        .collection("cars")
        .onSnapshot(snap => {
          const cars = [];
          snap.forEach(d => cars.push({ id: d.id, ...d.data() }));
          cb(cars);
        });
    }
    function observeRequests(code, cb) {
      return tripsCol()
        .doc(code)
        .collection("requests")
        .orderBy("createdAt", "asc")
        .onSnapshot(snap => {
          const reqs = [];
          snap.forEach(d => reqs.push({ id: d.id, ...d.data() }));
          cb(reqs);
        });
    }
    async function submitRequest(code, carId, riderName, note, riderId) {
      const ref = tripsCol()
        .doc(code)
        .collection("requests");
      // prevent duplicate pending by same rider for same car
      const dup = await ref
        .where("carId", "==", carId)
        .where("riderId", "==", riderId)
        .where("status", "in", ["pending", "accepted"])
        .get();
      if (!dup.empty) throw new Error("You already have a request for this car.");
      await ref.add({
        carId,
        riderName,
        note: note || "",
        riderId,
        status: "pending",
        createdAt: firebase.firestore.FieldValue.serverTimestamp()
      });
    }
    async function setRequestStatus(code, reqId, status) {
      await tripsCol()
        .doc(code)
        .collection("requests")
        .doc(reqId)
        .update({ status });
    }
    return {
      createTrip,
      getTrip,
      observeCars,
      observeRequests,
      submitRequest,
      setRequestStatus,
      mode: "firebase"
    };
  } else {
    // Local demo mode (single-browser)
    const KEY = "seatshare_local_db";
    function load() {
      try {
        return JSON.parse(localStorage.getItem(KEY)) || { trips: {} };
      } catch {
        return { trips: {} };
      }
    }
    function save(db) {
      localStorage.setItem(KEY, JSON.stringify(db));
    }
    function createTrip({ name, organizer, cars }) {
      const db = load();
      let code = randomCode(6);
      while (db.trips[code]) code = randomCode(6);
      db.trips[code] = {
        name,
        organizer,
        cars: cars.map(c => ({ id: crypto.randomUUID(), ...c })),
        requests: []
      };
      save(db);
      return code;
    }
    function getTrip(code) {
      const db = load();
      const t = db.trips[code];
      if (!t) return null;
      return { id: code, name: t.name, organizer: t.organizer };
    }
    function observeCars(code, cb) {
      // Polling mimic for demo
      const tick = () => {
        const db = load();
        const t = db.trips[code];
        if (!t) return;
        cb(t.cars.map(c => ({ ...c })));
      };
      tick();
      const iv = setInterval(tick, 600);
      return () => clearInterval(iv);
    }
    function observeRequests(code, cb) {
      const tick = () => {
        const db = load();
        const t = db.trips[code];
        if (!t) return;
        cb(t.requests.map(r => ({ ...r })));
      };
      tick();
      const iv = setInterval(tick, 600);
      return () => clearInterval(iv);
    }
    function submitRequest(code, carId, riderName, note, riderId) {
      const db = load();
      const t = db.trips[code];
      if (!t) throw new Error("Trip not found");
      if (
        t.requests.some(
          r => r.carId === carId && r.riderId === riderId && (r.status === "pending" || r.status === "accepted")
        )
      ) {
        throw new Error("You already have a request for this car.");
      }
      t.requests.push({
        id: crypto.randomUUID(),
        carId,
        riderName,
        note: note || "",
        riderId,
        status: "pending",
        createdAt: Date.now()
      });
      save(db);
    }
    function setRequestStatus(code, reqId, status) {
      const db = load();
      const t = db.trips[code];
      if (!t) throw new Error("Trip not found");
      const r = t.requests.find(x => x.id === reqId);
      if (!r) throw new Error("Request not found");
      r.status = status;
      save(db);
    }
    return {
      createTrip,
      getTrip,
      observeCars,
      observeRequests,
      submitRequest,
      setRequestStatus,
      mode: "local"
    };
  }
})();

// UI state management
const carDrafts = []; // cars before trip creation
const unlockedCars = {}; // carId -> true (per session)
let unsubCars = null,
  unsubReqs = null;

function renderCarDrafts() {
  const box = $("#carList");
  box.innerHTML = "";
  if (!carDrafts.length) {
    const hint = el("div", { className: "help" });
    hint.textContent = "No cars added yet. Add each driver’s car with seats and a PIN.";
    box.append(hint);
    return;
  }
  carDrafts.forEach((c, idx) => {
    const it = el("div", { className: "item" });
    const title = el("div", { className: "title" });
    title.append(
      el("div", {
        innerHTML: `<strong>${c.label || "Car"}</strong> — Driver: ${c.driver} • Seats: ${c.seats}`
      })
    );
    const tags = el("div", { className: "actions" });
    tags.append(el("span", { className: "tag", textContent: "PIN set" }));
    const rm = el("button", { className: "ghost", textContent: "Remove" });
    rm.onclick = () => {
      carDrafts.splice(idx, 1);
      renderCarDrafts();
    };
    tags.append(rm);
    it.append(title, el("div", { className: "muted small", textContent: c.label ? `Label: ${c.label}` : "" }), el("div", { className: "actions" }));
    it.querySelector(".actions").append(...tags.children);
    box.append(it);
  });
}

async function doCreateTrip() {
  const name = $("#tripName").value.trim() || "Untitled Trip";
  const organizer = $("#organizerName").value.trim() || "";
  if (!carDrafts.length) {
    toast("Add at least one car");
    return;
  }
  try {
    const code = await store.createTrip({ name, organizer, cars: carDrafts });
    $("#tripCode").textContent = code;
    const url = new URL(window.location.href);
    url.searchParams.set("trip", code);
    $("#shareLink").href = url.toString();
    $("#createTripResult").classList.remove("hidden");
    toast("Trip created");
  } catch (e) {
    console.error(e);
    toast(e.message || "Failed to create trip");
  }
}

async function addCarFromForm() {
  const driver = $("#carDriver").value.trim();
  const seats = Number($("#carSeats").value);
  const label = $("#carLabel").value.trim();
  const pin = $("#carPin").value.trim();
  if (!driver) return toast("Driver name required");
  if (!seats || seats < 1) return toast("Seats must be at least 1");
  if (!pin || pin.length < 4) return toast("PIN must be 4–8 digits");
  const pinHash = await hashPin(pin);
  carDrafts.push({ driver, seats, label, pinHash });
  $("#carDriver").value = "";
  $("#carSeats").value = 4;
  $("#carLabel").value = "";
  $("#carPin").value = "";
  renderCarDrafts();
  toast("Car added");
}

function clearObservers() {
  if (unsubCars) {
    try {
      unsubCars();
    } catch {}
    unsubCars = null;
  }
  if (unsubReqs) {
    try {
      unsubReqs();
    } catch {}
    unsubReqs = null;
  }
}

async function loadRiderView(code) {
  clearObservers();
  const trip = await store.getTrip(code);
  if (!trip) {
    toast("Trip not found");
    return;
  }
  $("#riderView").classList.remove("hidden");
  $("#tripTitle").textContent = `Trip: ${trip.name} ${trip.organizer ? `• Organizer: ${trip.organizer}` : ""}`;
  const carsBox = $("#carsForRiders");
  const myReqBox = $("#myRequests");
  carsBox.innerHTML = "";
  myReqBox.innerHTML = "";

  let cars = [],
    requests = [];

  unsubCars = store.observeCars(code, cs => {
    cars = cs;
    renderRiderCars();
    renderMyRequests();
  });
  unsubReqs = store.observeRequests(code, rs => {
    requests = rs;
    renderRiderCars();
    renderMyRequests();
  });

  function renderRiderCars() {
    carsBox.innerHTML = "";
    const acceptedByCar = Object.fromEntries(cars.map(c => [c.id, 0]));
    requests.forEach(r => {
      if (r.status === "accepted" && acceptedByCar[r.carId] != null) acceptedByCar[r.carId]++;
    });
    cars.forEach(c => {
      const left = seatsLeft(c, acceptedByCar[c.id]);
      const it = el("div", { className: "item" });
      const t = el("div", { className: "title" });
      const label = c.label ? `${c.label} — ` : "";
      t.append(
        el("div", {
          innerHTML: `<strong>${label || "Car"}</strong> Driver: ${c.driver} • Seats: ${c.seats} • `
        })
      );
      const tag = el("span", {
        className: "tag " + (left > 0 ? "ok" : "danger"),
        textContent: left > 0 ? `${left} left` : "Full"
      });
      t.append(tag);
      const reqBtn = el("button", { textContent: "Request seat" });
      reqBtn.disabled = left <= 0;
      reqBtn.onclick = async () => {
        const riderName = $("#riderName").value.trim();
        if (!riderName) return toast("Enter your name first");
        const note = prompt("Optional note for the driver? (meeting spot, luggage, etc.)") || "";
        try {
          await store.submitRequest(code, c.id, riderName, note, authUser.uid);
          toast("Request sent");
        } catch (e) {
          toast(e.message || "Could not send request");
        }
      };
      it.append(
        t,
        el("div", { className: "muted small", textContent: c.label ? `Label: ${c.label}` : "" }),
        el("div", { className: "actions", style: "margin-top:8px" })
      );
      it.querySelector(".actions").append(reqBtn);
      carsBox.append(it);
    });
  }

  function renderMyRequests() {
    myReqBox.innerHTML = "";
    const mine = requests
      .filter(r => r.riderId === authUser.uid)
      .sort((a, b) => (a.createdAt?.seconds || a.createdAt || 0) - (b.createdAt?.seconds || b.createdAt || 0));
    if (!mine.length) {
      const hint = el("div", { className: "help" });
      hint.textContent = "You have no requests yet.";
      myReqBox.append(hint);
      return;
    }
    mine.forEach(r => {
      const c = cars.find(x => x.id === r.carId);
      const it = el("div", { className: "item" });
      it.append(
        el("div", {
          className: "title",
          innerHTML: `<strong>Request to ${c ? (c.label ? c.label + " " : "Car ") : "Car"}</strong> — Driver: ${c ? c.driver : ""}`
        })
      );
      const st = el("span", {
        className: "tag " + (r.status === "accepted" ? "ok" : r.status === "denied" ? "danger" : "warn"),
        textContent: r.status
      });
      it.querySelector(".title").append(st);
      if (r.note) {
        it.append(el("div", { className: "muted small", textContent: `Your note: ${r.note}` }));
      }
      myReqBox.append(it);
    });
  }
}

async function loadManageView(code) {
  clearObservers();
  const trip = await store.getTrip(code);
  if (!trip) {
    toast("Trip not found");
    return;
  }
  $("#manageWrap").classList.remove("hidden");
  $("#manageTitle").textContent = `Trip: ${trip.name} ${trip.organizer ? `• Organizer: ${trip.organizer}` : ""}`;
  const box = $("#carsForDrivers");
  box.innerHTML = "";
  let cars = [],
    requests = [];

  unsubCars = store.observeCars(code, cs => {
    cars = cs;
    render();
  });
  unsubReqs = store.observeRequests(code, rs => {
    requests = rs;
    render();
  });

  function render() {
    box.innerHTML = "";
    const acceptedByCar = Object.fromEntries(cars.map(c => [c.id, 0]));
    requests.forEach(r => {
      if (r.status === "accepted" && acceptedByCar[r.carId] != null) acceptedByCar[r.carId]++;
    });
    cars.forEach(c => {
      const left = seatsLeft(c, acceptedByCar[c.id]);
      const it = el("div", { className: "item" });
      const head = el("div", { className: "title" });
      const label = c.label ? `${c.label} — ` : "";
      head.append(
        el("div", {
          innerHTML: `<strong>${label || "Car"}</strong> Driver: ${c.driver} • Seats: ${c.seats}`
        })
      );
      const tag = el("span", {
        className: "tag " + (left > 0 ? "ok" : "danger"),
        textContent: left > 0 ? `${left} left` : "Full"
      });
      head.append(tag);
      it.append(head);

      const unlocked = !!unlockedCars[c.id];
      if (!unlocked) {
        const pinRow = el("div", { className: "row", style: "margin-top:8px" });
        const pinInput = el("input", { type: "password", placeholder: "Enter driver PIN to manage" });
        const unlockBtn = el("button", { className: "secondary", textContent: "Unlock" });
        unlockBtn.onclick = async () => {
          const pin = pinInput.value.trim();
          if (!pin) return toast("PIN required");
          const hash = await hashPin(pin);
          if (hash === c.pinHash) {
            unlockedCars[c.id] = true;
            render();
            toast("Unlocked");
          } else toast("Incorrect PIN");
        };
        pinRow.append(pinInput, unlockBtn);
        it.append(pinRow);
      } else {
        // Accepted riders list
        const accepted = requests.filter(r => r.carId === c.id && r.status === "accepted");
        const pendings = requests.filter(r => r.carId === c.id && r.status === "pending");
        if (accepted.length) {
          const accList = el("div", { className: "list", style: "margin-top:6px" });
          accList.append(el("div", { className: "muted small", textContent: "Accepted riders" }));
          accepted.forEach(r => {
            const row = el("div", { className: "item" });
            row.append(el("div", { className: "title", innerHTML: `<strong>${r.riderName}</strong>` }));
            row.append(el("div", { className: "muted small", textContent: r.note ? `Note: ${r.note}` : "" }));
            accList.append(row);
          });
          it.append(accList);
        }
        // Pending requests
        const pendingList = el("div", { className: "list", style: "margin-top:8px" });
        pendingList.append(el("div", { className: "muted small", textContent: "Pending requests" }));
        if (!pendings.length) {
          pendingList.append(el("div", { className: "help", textContent: "No pending requests" }));
        } else {
          pendings.forEach(r => {
            const row = el("div", { className: "item" });
            const title = el("div", { className: "title" });
            title.append(el("div", { innerHTML: `<strong>${r.riderName}</strong>` }));
            const actions = el("div", { className: "actions" });
            const acceptBtn = el("button", { className: "ok", textContent: "Accept" });
            const denyBtn = el("button", { className: "danger", textContent: "Deny" });
            acceptBtn.onclick = async () => {
              // recompute seats left
              const acceptedCount = requests.filter(x => x.carId === c.id && x.status === "accepted").length;
              if (seatsLeft(c, acceptedCount) <= 0) {
                toast("Car is full");
                return;
              }
              try {
                await store.setRequestStatus(code, r.id, "accepted");
                toast("Accepted");
              } catch (e) {
                toast("Failed to accept");
              }
            };
            denyBtn.onclick = async () => {
              try {
                await store.setRequestStatus(code, r.id, "denied");
                toast("Denied");
              } catch (e) {
                toast("Failed to deny");
              }
            };
            actions.append(acceptBtn, denyBtn);
            title.append(actions);
            row.append(title);
            if (r.note) row.append(el("div", { className: "muted small", textContent: `Note: ${r.note}` }));
            pendingList.append(row);
          });
        }
        it.append(pendingList);
      }
      box.append(it);
    });
  }
}

// Wire up controls
$("#addCarBtn").onclick = addCarFromForm;
$("#resetCarsBtn").onclick = () => {
  carDrafts.splice(0);
  renderCarDrafts();
  toast("Cars reset");
};
$("#createTripBtn").onclick = doCreateTrip;
$("#joinTripBtn").onclick = () => {
  const code = $("#joinCode").value.trim().toUpperCase();
  if (!code) return toast("Enter a trip code");
  if (!$("#riderName").value.trim()) return toast("Enter your name");
  loadRiderView(code);
};
$("#loadManageBtn").onclick = () => {
  const code = $("#manageCode").value.trim().toUpperCase();
  if (!code) return toast("Enter a trip code");
  loadManageView(code);
};

// Deep link handling
(function initFromURL() {
  const url = new URL(window.location.href);
  const trip = (url.searchParams.get("trip") || "").toUpperCase();
  const role = (url.searchParams.get("role") || "").toLowerCase();
  if (trip) {
    $("#joinCode").value = trip;
    $("#manageCode").value = trip;
    if (role === "driver") {
      loadManageView(trip);
      window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" });
    } else {
      loadRiderView(trip);
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  }
})();

// Prefill demo
renderCarDrafts();