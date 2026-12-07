<?php
// This file is part of Moodle - https://moodle.org/
//
// Moodle is free software: you can redistribute it and/or modify
// it under the terms of the GNU General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Moodle is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU General Public License for more details.
//
// You should have received a copy of the GNU General Public License
// along with Moodle.  If not, see <https://www.gnu.org/licenses/>.

/**
 * AI provider chain for tiny_studiolms.
 *
 * @package    tiny_studiolms
 * @copyright  2026 Jean Lúcio
 * @license    https://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

namespace tiny_studiolms\ai;

/**
 * Routes every AI request through the shared ecosystem ladder:
 *   1. local_aihub (when installed), which resolves the user's personal then the site BYOK keys;
 *   2. Moodle core_ai, as the institutional fallback.
 *
 * The plugin holds no API key of its own and makes no HTTP request to an AI provider itself. The
 * hub is a soft dependency (class_exists), so a site running only core_ai works without it.
 *
 * @package    tiny_studiolms
 * @copyright  2026 Jean Lúcio
 * @license    https://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */
class provider_chain {
    /**
     * Returns true when at least one AI source can serve a request in the given context.
     *
     * A context whose course (or activity) has the AI tools turned off has none, whatever source
     * the site offers.
     *
     * @param \context $context Context the AI feature is offered in.
     * @return bool
     */
    public static function has_ai(\context $context): bool {
        if (!self::enabled_in_context($context)) {
            return false;
        }
        if (class_exists(\local_aihub\ai::class) && \local_aihub\ai::is_available()) {
            return true;
        }
        return self::has_core_ai();
    }

    /**
     * Tells whether the course (or the activity) of a context has the AI tools turned on.
     *
     * The switch says whether the course accepts AI tools at all, whoever provides them, so it
     * holds for the AI Hub as well as for core_ai: the hub never learns which course a request
     * comes from and cannot check it itself. Core answers from Moodle 5.1; before it there is no
     * such switch and the answer is yes, as it always is outside a course.
     *
     * @param \context $context Context the AI feature is offered or used in.
     * @return bool
     */
    public static function enabled_in_context(\context $context): bool {
        if (!class_exists(\core_ai\manager::class) || !class_exists(\core_ai\aiactions\generate_text::class)) {
            return true;
        }
        try {
            $manager = \core\di::get(\core_ai\manager::class);
        } catch (\Throwable $e) {
            return true;
        }
        if (!method_exists($manager, 'is_action_enabled_in_context')) {
            return true;
        }
        return (bool) $manager->is_action_enabled_in_context($context, \core_ai\aiactions\generate_text::class);
    }

    /**
     * Sends a system + user prompt through the provider chain.
     *
     * @param string $system System instruction.
     * @param string $user User prompt text.
     * @param bool $jsonmode Whether structured JSON output is requested.
     * @param string $description Short label of what is generated, for the hub usage log.
     * @param \context $context Context the request is made in.
     * @return array Keys: success (bool), data (string), provider (string), message (string),
     *               attempted (bool — false when no AI source was available at all).
     * @throws \moodle_exception When the AI tools are turned off in the context.
     */
    public static function send(
        string $system,
        string $user,
        bool $jsonmode,
        string $description,
        \context $context
    ): array {
        global $USER;

        // Checked here as well as before the AI tabs are shown: a web service can be called directly.
        if (!self::enabled_in_context($context)) {
            throw new \moodle_exception('ai_disabledincourse', 'tiny_studiolms');
        }

        // The editor asks for the policy before an AI tab opens; this stops a direct call to a web service.
        if (self::has_ai($context)) {
            \tiny_studiolms\local\ai_policy::require_agreed((int) $USER->id);
        }

        $result = ['success' => false, 'data' => '', 'provider' => '', 'message' => '', 'attempted' => false];

        if (class_exists(\local_aihub\ai::class) && \local_aihub\ai::is_available()) {
            $hub = \local_aihub\ai::generate_text($system, $user, $jsonmode, 'tiny_studiolms', $description);
            $result = [
                'success'   => !empty($hub['success']),
                'data'      => (string) ($hub['data'] ?? ''),
                'provider'  => (string) ($hub['provider'] ?? ''),
                'message'   => (string) ($hub['message'] ?? ''),
                'attempted' => true,
            ];
            if ($result['success'] && $result['data'] !== '') {
                return $result;
            }
        }

        if (self::has_core_ai()) {
            $coreresult = self::call_core_ai($system, $user, $context);
            // When both sources fail, keep the hub's failure: its message carries the real cause (e.g. an
            // invalid key), which core_ai's generic failure would mask.
            if ($coreresult['success'] || !$result['attempted']) {
                return $coreresult;
            }
        }

        return $result;
    }

    /**
     * Returns true when core_ai has a text-generation provider enabled.
     *
     * @return bool
     */
    private static function has_core_ai(): bool {
        if (
            !class_exists(\core_ai\manager::class)
            || !class_exists(\core_ai\aiactions\generate_text::class)
        ) {
            return false;
        }

        try {
            $actionclass = \core_ai\aiactions\generate_text::class;
            $manager = \core\di::get(\core_ai\manager::class);
            $providers = $manager->get_providers_for_actions([$actionclass], true);
            return !empty($providers[$actionclass]);
        } catch (\Throwable $e) {
            return false;
        }
    }

    /**
     * Generates text via core_ai in the given context.
     *
     * The generate_text action has a single prompt field, so the system instruction is prepended.
     *
     * @param string $system System instruction.
     * @param string $user User prompt text.
     * @param \context $context Context the request is made in (also the action's contextid).
     * @return array Same shape as send().
     */
    private static function call_core_ai(string $system, string $user, \context $context): array {
        global $USER;

        $label = get_string('provider_coreai', 'tiny_studiolms');
        $failure = ['success' => false, 'data' => '', 'provider' => $label, 'message' => '', 'attempted' => true];

        try {
            $manager = \core\di::get(\core_ai\manager::class);
            $action = new \core_ai\aiactions\generate_text(
                contextid: $context->id,
                userid: (int) $USER->id,
                prompttext: trim($system . "\n\n" . $user),
            );
            $response = $manager->process_action($action);
            if (!$response->get_success()) {
                $failure['message'] = 'core_ai: provider returned failure';
                return $failure;
            }
            $content = (string) ($response->get_response_data()['generatedcontent'] ?? '');
            if ($content === '') {
                $failure['message'] = 'core_ai: empty response';
                return $failure;
            }
            return ['success' => true, 'data' => $content, 'provider' => $label, 'message' => '', 'attempted' => true];
        } catch (\Throwable $e) {
            $failure['message'] = 'core_ai: ' . $e->getMessage();
            return $failure;
        }
    }
}
