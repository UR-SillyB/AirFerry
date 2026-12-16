// After :app:compileDebugKotlin, put app/build/tmp/kotlin-classes/debug and
// kotlin-stdlib on the classpath. Run java -cp ... scripts/ExposureReplay.java file.csv
import com.airferry.app.scan.ScreenExposure;
import java.nio.file.*;
import java.util.*;

class ExposureReplay {
    static class Window {
        int hits, unique, white;
        long shutter;
        List<Double> times = new ArrayList<>();
        void add(String[] row) {
            hits += Integer.parseInt(row[7]);
            unique += Integer.parseInt(row[8]);
            white = Integer.parseInt(row[5]);
            shutter = Math.round(Double.parseDouble(row[4]) * 1e6);
            times.add(Double.parseDouble(row[9]));
        }
        double p95() {
            if (times.size() != 60) throw new IllegalArgumentException("Incomplete sweep");
            return times.stream().sorted().toList().get(56);
        }
    }
    public static void main(String[] args) throws Exception {
        System.out.println("input,carrier,scene,policy,steady,hits,unique,p95ms,trace");
        for (String path : args) {
            Map<String,Window[]> rows = new LinkedHashMap<>();
            for (String line : Files.readAllLines(Path.of(path)).stream().skip(1).toList()) {
                String[] r = line.split(",");
                Window[] pair = rows.computeIfAbsent(r[0]+","+r[1], k -> new Window[]{new Window(),new Window()});
                pair[r[3].equals("auto") ? 0 : 1].add(r);
            }
            if (rows.size() != 8) throw new IllegalArgumentException("Incomplete scenarios");
            rows.forEach((key,pair) -> {
                int iso = switch (key.split(",")[1]) {
                    case "bright" -> 100;
                    case "normal" -> 200;
                    case "dim" -> 485;
                    case "too_dark" -> 1144;
                    default -> throw new IllegalArgumentException(key);
                };
                for (String policy : List.of("A","B")) {
                    ScreenExposure e = new ScreenExposure();
                    StringJoiner trace = new StringJoiner(">");
                    // Repeat the same 60-frame statistics twice per 2 s window.
                    // Select measured steady-state results, never add repeated payloads.
                    for (int i=0;i<4;i++) {
                        boolean manual = e.getAdaptiveShort();
                        Window w = pair[manual ? 1 : 0];
                        trace.add(manual ? "short" : "auto");
                        e.setSensorIso(manual ? e.getIso() : iso);
                        e.setShutterNs(w.shutter);
                        if (policy.equals("B")) e.adapt(w.white, key.startsWith("AFgrid,"), 4, w.hits*2, 120, 2000, true);
                        else e.adjust(w.white, false, w.hits*2);
                    }
                    Window w = pair[e.getAdaptiveShort() ? 1 : 0];
                    System.out.println(Path.of(path).getFileName()+","+key+","+policy+","+
                        (e.getAdaptiveShort() ? "short":"auto")+","+w.hits+","+w.unique+","+w.p95()+","+trace);
                }
            });
        }
    }
}
