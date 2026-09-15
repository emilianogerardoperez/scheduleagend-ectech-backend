const assert = require("node:assert/strict");
const { normalizeDoctorObservation: normalize } = require("../services/doctorObservation");
assert.deepEqual(normalize("doctor", " Indicaciones ", " Línea 1\nLínea 2 "), { title: "Indicaciones", text: "Línea 1\nLínea 2" });
assert.deepEqual(normalize("secretary", "Título", "Texto"), { title: null, text: null });
assert.deepEqual(normalize("doctor", " ", " "), { title: null, text: null });
assert.equal(normalize("doctor", "Título", "á".repeat(100000)).text.length, 100000);
for (const [title, text] of [["Título", ""], ["", "Texto"], [[], "Texto"], ["Título", {}], ["a".repeat(256), "Texto"], ["Título", "a".repeat(100001)]]) {
  assert.throws(() => normalize("doctor", title, text));
}
console.log("Validación de observaciones: OK");
