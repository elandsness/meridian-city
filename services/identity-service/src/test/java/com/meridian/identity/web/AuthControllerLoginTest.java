package com.meridian.identity.web;

import com.meridian.identity.domain.Account;
import com.meridian.identity.domain.Identity;
import com.meridian.identity.repository.AccountRepository;
import com.meridian.identity.repository.IdentityRepository;
import com.meridian.industry.IndustryContext;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.web.server.ResponseStatusException;

import java.util.Arrays;
import java.util.Map;
import java.util.Optional;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/**
 * FR-5.7/FR-5.8/FR-5.10: the customer pool is global. Identity resolution never
 * takes an industry -- the same credentials resolve to the same identity_id
 * whatever industry the request carries (login anywhere yields the same
 * customer reference), while the business rows that carry the reference stay
 * industry-scoped (pinned on the journey side).
 */
class AuthControllerLoginTest {

    @AfterEach
    void clear() {
        IndustryContext.set(null);
        org.slf4j.MDC.remove(IndustryContext.MDC_KEY);
    }

    private final IdentityRepository identityRepository = mock(IdentityRepository.class);
    private final AccountRepository accountRepository = mock(AccountRepository.class);
    private final PasswordEncoder passwordEncoder = mock(PasswordEncoder.class);
    private final AuthController controller =
            new AuthController(identityRepository, accountRepository, passwordEncoder);

    @Test
    void theCustomerPoolHasNoIndustryColumn() {
        // FR-5.7: no industry on the identity schema -- the pool is global, so the
        // customer reference is the one link allowed to resolve outside an industry.
        assertTrue(Arrays.stream(Identity.class.getDeclaredFields())
                        .noneMatch(f -> f.getName().toLowerCase().contains("industry")),
                "Identity must not carry an industry -- FR-5.7/FR-5.10");
        assertTrue(Arrays.stream(Account.class.getDeclaredFields())
                        .noneMatch(f -> f.getName().toLowerCase().contains("industry")),
                "Account must not carry an industry -- FR-5.7/FR-5.10");
    }

    @Test
    void theSameCredentialsResolveToTheSameIdentityInEveryIndustry() {
        Identity identity = mock(Identity.class);
        when(identity.getId()).thenReturn("identity-1");
        when(identity.getEmail()).thenReturn("customer@example.test");
        when(identity.getFirstName()).thenReturn("Test");
        when(identity.getLastName()).thenReturn("Customer");
        Account account = mock(Account.class);
        when(account.getIsActive()).thenReturn(true);
        when(account.getPasswordHash()).thenReturn("hash-of-test-pw");
        when(identityRepository.findByEmail("customer@example.test")).thenReturn(Optional.of(identity));
        when(accountRepository.findByIdentityId("identity-1")).thenReturn(Optional.of(account));
        when(passwordEncoder.matches("test-pw", "hash-of-test-pw")).thenReturn(true);

        IndustryContext.set("airport");
        Map<String, String> underAirport =
                controller.login(Map.of("email", "customer@example.test", "password", "test-pw"));
        IndustryContext.set("shipping");
        Map<String, String> underShipping =
                controller.login(Map.of("email", "customer@example.test", "password", "test-pw"));

        assertEquals("identity-1", underAirport.get("identity_id"));
        assertEquals(underAirport.get("identity_id"), underShipping.get("identity_id"),
                "FR-5.10: the customer reference resolves outside any industry");
    }

    @Test
    void unknownCredentialsFailTheSameWayInEveryIndustry() {
        when(identityRepository.findByEmail("nobody@example.test")).thenReturn(Optional.empty());

        IndustryContext.set("airport");
        assertThrows(ResponseStatusException.class,
                () -> controller.login(Map.of("email", "nobody@example.test", "password", "test-pw")));
        IndustryContext.set("shipping");
        assertThrows(ResponseStatusException.class,
                () -> controller.login(Map.of("email", "nobody@example.test", "password", "test-pw")));
    }
}