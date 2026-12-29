// BUMP probe: streams the A0 voltage as ASCII lines at 10 Hz, 115200 baud
void setup() {
  Serial.begin(115200);
}

void loop() {
  int raw = analogRead(A0);
  float v = raw * (5.0 / 1023.0);
  Serial.println(v, 5);     // e.g. "2.48730"
  delay(100);               // 10 Hz
}
