<?php
// Request-boundary adapter for local PHP development without ext-opentelemetry.
// If the Symfony profiler is enabled, export its measured controller events
// and aggregate Doctrine timings. SQL parameters and request bodies are ignored.
if (PHP_SAPI === 'cli' || !getenv('GRAPH_MAP_OTLP_ENDPOINT') || !getenv('GRAPH_MAP_OTLP_TOKEN')) {
    return;
}

$graphMapStart = (int) round(microtime(true) * 1000000000);
$graphMapClock = hrtime(true);
$graphMapIncoming = $_SERVER['HTTP_TRACEPARENT'] ?? '';
$graphMapParent = preg_match('/^00-([a-f0-9]{32})-([a-f0-9]{16})-[a-f0-9]{2}$/i', $graphMapIncoming, $graphMapMatch) === 1;
$graphMapTrace = $graphMapParent ? strtolower($graphMapMatch[1]) : bin2hex(random_bytes(16));
$graphMapSpan = bin2hex(random_bytes(8));
$graphMapParentId = $graphMapParent ? strtolower($graphMapMatch[2]) : '';

register_shutdown_function(static function () use ($graphMapStart, $graphMapClock, $graphMapTrace, $graphMapSpan, $graphMapParentId): void {
    try {
        $attribute = static function (string $key, mixed $value): array {
            return ['key' => $key, 'value' => is_int($value) ? ['intValue' => (string) $value] :
                (is_float($value) ? ['doubleValue' => $value] : ['stringValue' => (string) $value])];
        };
        $attributes = static function (array $values) use ($attribute): array {
            $result = [];
            foreach ($values as $key => $value) {
                if (is_scalar($value)) {
                    $result[] = $attribute($key, $value);
                }
            }
            return $result;
        };
        $method = (string) ($_SERVER['REQUEST_METHOD'] ?? 'HTTP');
        $path = (string) (parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH) ?: '/');
        $status = http_response_code() ?: 200;
        $end = $graphMapStart + (hrtime(true) - $graphMapClock);
        $attrs = ['http.request.method' => $method, 'http.route' => substr($path, 0, 180), 'http.response.status_code' => $status];
        $spans = [];
        $request = $GLOBALS['request'] ?? null;
        $kernel = $GLOBALS['kernel'] ?? null;
        $response = $GLOBALS['response'] ?? null;
        if ($request && method_exists($request, 'getPathInfo')) {
            $attrs['http.route'] = substr((string) $request->getPathInfo(), 0, 180);
            $controller = $request->attributes->get('_controller');
            if (is_string($controller) && str_contains($controller, '::')) {
                [$class, $name] = explode('::', $controller, 2);
                try {
                    $methodReflection = new ReflectionMethod($class, $name);
                    $attrs['code.file.path'] = $methodReflection->getFileName();
                    $attrs['code.line.number'] = $methodReflection->getStartLine();
                    $attrs['code.function.name'] = $controller;
                } catch (Throwable) {}
            }
        }
        // Symfony's public profiler API exposes durations and event periods.
        // Do not synthesize query start times when only an aggregate is known.
        if ($kernel && $response && method_exists($kernel, 'getContainer')) {
            try {
                $container = $kernel->getContainer();
                if ($container->has('profiler')) {
                    $profile = $container->get('profiler')->loadProfileFromResponse($response);
                    if ($profile && $profile->hasCollector('db')) {
                        $db = $profile->getCollector('db');
                        $attrs['graphmap.db.query_count'] = (int) $db->getQueryCount();
                        $attrs['graphmap.db.duration_ms'] = (float) $db->getTime() * 1000;
                    }
                    if ($profile && $profile->hasCollector('time')) {
                        foreach ($profile->getCollector('time')->getEvents() as $name => $event) {
                            if (count($spans) >= 80 || !preg_match('/controller|doctrine|http_client|kernel\./i', (string) $name)) {
                                continue;
                            }
                            foreach ($event->getPeriods() as $period) {
                                if (count($spans) >= 80) break;
                                $startTime = (int) round(($event->getOrigin() + $period->getStartTime()) * 1000000);
                                $endTime = (int) round(($event->getOrigin() + $period->getEndTime()) * 1000000);
                                if ($startTime < $graphMapStart || $endTime < $startTime || $endTime > $end) continue;
                                $spans[] = ['traceId' => $graphMapTrace, 'spanId' => bin2hex(random_bytes(8)), 'parentSpanId' => $graphMapSpan,
                                    'name' => substr((string) $name, 0, 160), 'kind' => 1,
                                    'startTimeUnixNano' => (string) $startTime, 'endTimeUnixNano' => (string) $endTime,
                                    'attributes' => $attributes(['graphmap.instrumentation' => 'symfony-profiler'])];
                            }
                        }
                    }
                }
            } catch (Throwable) {
                // Profiling is optional and must never affect the response.
            }
        }
        $attrs['graphmap.instrumentation'] = 'php-request';
        $spans[] = ['traceId' => $graphMapTrace, 'spanId' => $graphMapSpan, 'parentSpanId' => $graphMapParentId,
            'name' => $method . ' ' . $attrs['http.route'], 'kind' => 2,
            'startTimeUnixNano' => (string) $graphMapStart, 'endTimeUnixNano' => (string) $end,
            'status' => ['code' => $status >= 500 ? 2 : 1], 'attributes' => $attributes($attrs)];
        $body = json_encode(['resourceSpans' => [['resource' => ['attributes' => $attributes([
            'service.name' => getenv('OTEL_SERVICE_NAME') ?: 'php', 'telemetry.sdk.language' => 'php',
        ])], 'scopeSpans' => [['scope' => ['name' => 'graph-map.local-php'], 'spans' => $spans]]]]], JSON_THROW_ON_ERROR);
        $endpoint = getenv('GRAPH_MAP_OTLP_ENDPOINT');
        $token = getenv('GRAPH_MAP_OTLP_TOKEN');
        if (function_exists('curl_init')) {
            $curl = curl_init($endpoint);
            curl_setopt_array($curl, [CURLOPT_POST => true, CURLOPT_POSTFIELDS => $body, CURLOPT_RETURNTRANSFER => true,
                CURLOPT_HTTPHEADER => ['Content-Type: application/json', 'x-graph-map-token: ' . $token],
                CURLOPT_CONNECTTIMEOUT_MS => 250, CURLOPT_TIMEOUT_MS => 750]);
            @curl_exec($curl);
            curl_close($curl);
        } else {
            @file_get_contents($endpoint, false, stream_context_create(['http' => ['method' => 'POST', 'content' => $body,
                'header' => "Content-Type: application/json\r\nx-graph-map-token: " . $token . "\r\n", 'timeout' => 0.75]]));
        }
    } catch (Throwable) {
        // Telemetry must not change the application's HTTP result.
    }
});
