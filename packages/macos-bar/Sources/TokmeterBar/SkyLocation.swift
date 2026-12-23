// SkyLocation.swift — Single-shot CoreLocation lookup + SkySettings popover.
//
// Only started by clicking "Use My Location". Uses single-shot `requestLocation()`
// (never continuous `startUpdatingLocation()`), immediately clears after fix or
// error, and cleans up in `deinit`. Coordinates remain in memory only.

import CoreLocation
import SwiftUI

@MainActor
final class SkyLocator: NSObject, @preconcurrency CLLocationManagerDelegate {
    private var service: CLLocationManager?
    private var completion: ((SkyPlace?) -> Void)?
    private var requested = false

    func locate(_ done: @escaping (SkyPlace?) -> Void) {
        cancel()
        completion = done
        let manager = CLLocationManager()
        service = manager
        manager.desiredAccuracy = kCLLocationAccuracyThreeKilometers
        manager.delegate = self
        authorize(manager)
    }

    func cancel() {
        service?.delegate = nil
        service?.stopUpdatingLocation()
        service = nil
        requested = false
        completion = nil
    }

    deinit {
        service?.delegate = nil
        service?.stopUpdatingLocation()
        service = nil
        completion = nil
    }

    private func finish(_ place: SkyPlace?) {
        let deliver = completion
        cancel()
        deliver?(place)
    }

    private func authorize(_ manager: CLLocationManager) {
        guard service === manager else { return }
        switch manager.authorizationStatus {
        case .notDetermined:
            manager.requestWhenInUseAuthorization()
        case .authorizedAlways, .authorizedWhenInUse:
            if !requested {
                requested = true
                manager.requestLocation()
            }
        default:
            finish(nil)
        }
    }

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        if manager.authorizationStatus != .notDetermined {
            authorize(manager)
        }
    }

    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard service === manager else { return }
        guard let last = locations.last,
              last.horizontalAccuracy >= 0,
              last.horizontalAccuracy < 50_000,
              abs(last.timestamp.timeIntervalSinceNow) < 1200 else {
            finish(nil)
            return
        }
        func approx(_ n: Double) -> Double { (n * 100).rounded() / 100 }
        finish(SkyPlace(approx(last.coordinate.latitude), approx(last.coordinate.longitude), "My location"))
    }

    func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        if service === manager {
            finish(nil)
        }
    }
}

struct SkySettings: View {
    @ObservedObject var clock: DayClock = .shared
    @State private var show = false
    @State private var lat = ""
    @State private var lon = ""
    @State private var custom = false
    @State private var selectedZone = TimeZone.current.identifier

    private func applyCoordinates() {
        guard let point = manual, let zone = TimeZone(identifier: selectedZone) else { return }
        clock.use(point, zone: zone)
        lat = ""
        lon = ""
        custom = false
    }

    private var manual: SkyPlace? {
        func number(_ s: String) -> Double? {
            Double(s.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: ",", with: "."))
        }
        guard let y = number(lat), let x = number(lon) else { return nil }
        return SkyPlace(y, x, "Custom location")
    }

    var body: some View {
        Button { show.toggle() } label: {
            ViewThatFits(in: .horizontal) {
                if clock.override == nil {
                    Label("\(clock.solar.place.name) · Use My Location…", systemImage: "location").fixedSize()
                }
                Label(clock.locationTitle, systemImage: clock.override == nil ? "location" : "location.fill").fixedSize()
                Image(systemName: "location.circle")
            }
        }
        .accessibilityLabel(clock.override == nil ? "\(clock.solar.place.name) (estimated), Use My Location…" : "Sky location, " + clock.locationTitle)
        .help("Sunrise, sunset, moon phase and location")
        .popover(isPresented: $show, arrowEdge: .bottom) {
            VStack(alignment: .leading, spacing: 13) {
                HStack {
                    Text("Sun & moon").font(.title2.bold())
                    Spacer()
                    Text(clock.displayTime).monospacedDigit().foregroundStyle(.secondary)
                }
                Text(clock.locationTitle + "  ·  " + clock.solar.calendar.timeZone.identifier)
                    .font(.subheadline)
                HStack(spacing: 18) {
                    Label(clock.solar.stamp(clock.solar.rise), systemImage: "sunrise.fill")
                        .accessibilityLabel("Sunrise " + clock.solar.stamp(clock.solar.rise))
                    Label(clock.solar.stamp(clock.solar.set), systemImage: "sunset.fill")
                        .accessibilityLabel("Sunset " + clock.solar.stamp(clock.solar.set))
                }
                .symbolRenderingMode(.multicolor)
                .font(.title3.monospacedDigit())
                HStack {
                    PhaseIcon(phase: clock.moon).frame(width: 24, height: 24)
                    Text(clock.moon.name)
                    Spacer()
                    Text("\(clock.moon.percent)% lit").monospacedDigit()
                }
                Divider()
                if clock.override == nil {
                    Text("Sunrise and sunset are estimated from your current time zone (\(TimeZone.current.identifier)). Share your approximate location for exact local horizon times.")
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Button(clock.locating ? "Finding location…" : "Use My Location") { clock.locate() }
                    .buttonStyle(.borderedProminent)
                    .disabled(clock.locating)
                if clock.override != nil || clock.locating {
                    Button("Use Local Time Zone Estimate") { clock.use(nil) }
                }
                if let error = clock.issue {
                    Text(error)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                DisclosureGroup("Enter coordinates", isExpanded: $custom) {
                    VStack(alignment: .leading, spacing: 7) {
                        HStack(spacing: 10) {
                            VStack(alignment: .leading) {
                                Text("Latitude").font(.caption.bold())
                                TextField("−90 to 90", text: $lat).accessibilityLabel("Latitude, minus 90 to 90")
                            }
                            VStack(alignment: .leading) {
                                Text("Longitude").font(.caption.bold())
                                TextField("−180 to 180", text: $lon).accessibilityLabel("Longitude, minus 180 to 180")
                            }
                        }
                        .onSubmit { applyCoordinates() }
                        if !lat.isEmpty && !lon.isEmpty && manual == nil {
                            Text("Enter a latitude from −90 to 90 and a longitude from −180 to 180.")
                                .foregroundStyle(.orange)
                                .font(.caption)
                                .fixedSize(horizontal: false, vertical: true)
                        } else {
                            Text("Decimal degrees, north and east positive.").font(.caption)
                        }
                        Picker("Time zone", selection: $selectedZone) {
                            ForEach(TimeZone.knownTimeZoneIdentifiers, id: \.self) { Text($0).tag($0) }
                        }
                        .controlSize(.small)
                        Button("Apply", action: applyCoordinates).disabled(manual == nil)
                    }
                    .padding(.top, 5)
                }
                Text("Use My Location requests one single-shot reading and uses your Mac’s time zone. Coordinates stay in memory for this session only.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .controlSize(.regular)
            .padding(18)
            .frame(width: 320)
        }
    }
}
